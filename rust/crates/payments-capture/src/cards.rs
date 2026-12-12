use std::collections::{BTreeMap, BTreeSet};

use chrono::Datelike;
use molecule_api::payments::{PaymentError, PaymentMethod, SetupIntent, SetupIntentParams};
use uuid::Uuid;

use crate::Capture;

/// Synthetic card display information. PAN and security-code fields are unavailable.
pub struct Card {
    pub brand: String,
    pub last4: String,
    pub exp_month: u8,
    pub exp_year: Option<u16>,
}

impl Default for Card {
    fn default() -> Self {
        Self {
            brand: "visa".to_owned(),
            last4: "4242".to_owned(),
            exp_month: 12,
            exp_year: None,
        }
    }
}

/// Captured setup intent record for ledger inspection.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CapturedSetupIntent {
    pub id: String,
    pub client_secret: String,
    pub customer_id: String,
    pub metadata: BTreeMap<String, String>,
    pub payment_method: Option<String>,
}

/// Captured saved card record including its current attachment state (`customer_id`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CapturedPaymentMethod {
    pub customer_id: Option<String>,
    pub method: PaymentMethod,
}

#[derive(Default)]
pub(super) struct CardLedger {
    customers: BTreeSet<String>,
    setups: BTreeMap<String, Setup>,
    idempotency: BTreeMap<String, String>,
    methods: BTreeMap<String, SavedCard>,
}

struct SavedCard {
    customer_id: Option<String>,
    method: PaymentMethod,
}

struct Setup {
    requested_customer: Option<String>,
    customer_id: String,
    metadata: BTreeMap<String, String>,
    payment_method: Option<String>,
}

impl Setup {
    fn response(&self, id: &str) -> SetupIntent {
        SetupIntent {
            id: id.to_owned(),
            client_secret: format!("{id}_secret_capture"),
            customer_id: self.customer_id.clone(),
        }
    }
}

impl Capture {
    pub(super) fn create_setup_intent(
        &self,
        input: SetupIntentParams,
    ) -> Result<SetupIntent, PaymentError> {
        let mut state = self.state()?;
        if let Some(key) = &input.idempotency_key {
            if key.is_empty() {
                return Err(PaymentError::InvalidInput);
            }
            if let Some(id) = state.cards.idempotency.get(key) {
                let setup = state
                    .cards
                    .setups
                    .get(id)
                    .ok_or(PaymentError::RecordsUnavailable)?;
                if setup.requested_customer != input.customer_id || setup.metadata != input.metadata
                {
                    return Err(PaymentError::InvalidInput);
                }
                return Ok(setup.response(id));
            }
        }
        let customer = if let Some(id) = input.customer_id.as_ref() {
            if !state.cards.customers.contains(id)
                && !state.customers.values().any(|known| known == id)
            {
                return Err(PaymentError::InvalidInput);
            }
            id.clone()
        } else {
            let id = state.id("cus");
            state.cards.customers.insert(id.clone());
            if let Some(user) = input
                .metadata
                .get("userId")
                .and_then(|value| Uuid::parse_str(value).ok())
            {
                state.customers.entry(user).or_insert_with(|| id.clone());
            }
            id
        };
        let id = state.id("seti");
        let setup = Setup {
            requested_customer: input.customer_id,
            customer_id: customer,
            metadata: input.metadata,
            payment_method: None,
        };
        let response = setup.response(&id);
        if let Some(key) = input.idempotency_key {
            state.cards.idempotency.insert(key, id.clone());
        }
        state.cards.setups.insert(id.clone(), setup);
        state.record_op("setup_intent.create", (self.config.clock)(), Some(id));
        Ok(response)
    }

    pub fn setup_intents(&self) -> Result<Vec<CapturedSetupIntent>, PaymentError> {
        Ok(self
            .state()?
            .cards
            .setups
            .iter()
            .map(|(id, setup)| CapturedSetupIntent {
                id: id.clone(),
                client_secret: format!("{id}_secret_capture"),
                customer_id: setup.customer_id.clone(),
                metadata: setup.metadata.clone(),
                payment_method: setup.payment_method.clone(),
            })
            .collect())
    }

    pub fn payment_methods(&self) -> Result<Vec<CapturedPaymentMethod>, PaymentError> {
        Ok(self
            .state()?
            .cards
            .methods
            .values()
            .map(|saved| CapturedPaymentMethod {
                customer_id: saved.customer_id.clone(),
                method: saved.method.clone(),
            })
            .collect())
    }

    pub fn confirm_setup_intent(
        &self,
        setup_id: &str,
        card: Card,
    ) -> Result<PaymentMethod, PaymentError> {
        if card.brand.trim().is_empty()
            || card.last4.len() != 4
            || !card.last4.bytes().all(|part| part.is_ascii_digit())
            || !(1..=12).contains(&card.exp_month)
        {
            return Err(PaymentError::InvalidInput);
        }
        let year = match card.exp_year {
            Some(year) => year,
            None => u16::try_from((self.config.clock)().year().saturating_add(3))
                .map_err(|_| PaymentError::InvalidInput)?,
        };
        let mut state = self.state()?;
        let setup = state
            .cards
            .setups
            .get(setup_id)
            .ok_or(PaymentError::InvalidInput)?;
        if setup.payment_method.is_some() {
            return Err(PaymentError::InvalidInput);
        }
        let customer_id = Some(setup.customer_id.clone());
        let id = state.id("pm");
        let method = PaymentMethod {
            id: id.clone(),
            brand: card.brand,
            last4: card.last4,
            exp_month: card.exp_month,
            exp_year: year,
            customer_id: customer_id.clone(),
        };
        state.cards.methods.insert(
            id.clone(),
            SavedCard {
                customer_id,
                method: method.clone(),
            },
        );
        state
            .cards
            .setups
            .get_mut(setup_id)
            .ok_or(PaymentError::RecordsUnavailable)?
            .payment_method = Some(id.clone());
        state.record_op("setup_intent.confirm", (self.config.clock)(), Some(id));
        Ok(method)
    }

    pub(super) fn captured_payment_method(
        &self,
        method_id: &str,
    ) -> Result<Option<PaymentMethod>, PaymentError> {
        Ok(self.state()?.cards.methods.get(method_id).map(|entry| {
            let mut method = entry.method.clone();
            method.customer_id = entry.customer_id.clone();
            method
        }))
    }

    pub(super) fn detach_captured_method(&self, method_id: &str) -> Result<bool, PaymentError> {
        let mut state = self.state()?;
        let detached = state
            .cards
            .methods
            .get_mut(method_id)
            .and_then(|entry| {
                entry.method.customer_id = None;
                entry.customer_id.take()
            })
            .is_some();
        if detached {
            state.record_op(
                "payment_method.detach",
                (self.config.clock)(),
                Some(method_id.to_owned()),
            );
        }
        Ok(detached)
    }
}
