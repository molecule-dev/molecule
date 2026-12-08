use std::{fmt, sync::Arc};

use super::{
    CALENDAR, CalendarCredentials, CalendarError, CalendarEvent, CalendarProvider, CalendarResult,
    CalendarSummary, EventUpdate, FindFreeSlotsOptions, FreeBusyResult, ListEventsOptions,
};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

/// Calendar operations through one application's default provider.
///
/// Load the calling user's credentials for each operation and persist any rotated
/// credentials returned by that operation.
pub struct CalendarClient<'a>(&'a Registry);

impl<'a> CalendarClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(CALENDAR);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn CalendarProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(CALENDAR, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(CALENDAR)
    }

    pub fn optional_provider(&self) -> Option<Arc<dyn CalendarProvider>> {
        self.0.get(CALENDAR)
    }

    pub fn provider(&self) -> Result<Arc<dyn CalendarProvider>, CalendarClientError> {
        super::provider(self.0).map_err(|source| CalendarClientError::NotConfigured {
            message: translate(
                self.0,
                "calendar.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(
                        "Calendar provider not configured. Call setProvider() first.",
                    ),
                    ..TranslateOptions::default()
                },
            ),
            source,
        })
    }

    pub async fn list_calendars(
        &self,
        credentials: &CalendarCredentials,
    ) -> Result<CalendarResult<Vec<CalendarSummary>>, CalendarClientError> {
        Ok(self.provider()?.list_calendars(credentials).await?)
    }

    pub async fn list_events(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        options: &ListEventsOptions,
    ) -> Result<CalendarResult<Vec<CalendarEvent>>, CalendarClientError> {
        Ok(self
            .provider()?
            .list_events(credentials, calendar_id, options)
            .await?)
    }

    pub async fn create_event(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        event: CalendarEvent,
    ) -> Result<CalendarResult<CalendarEvent>, CalendarClientError> {
        Ok(self
            .provider()?
            .create_event(credentials, calendar_id, event)
            .await?)
    }

    pub async fn update_event(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        event_id: &str,
        update: EventUpdate,
    ) -> Result<CalendarResult<CalendarEvent>, CalendarClientError> {
        Ok(self
            .provider()?
            .update_event(credentials, calendar_id, event_id, update)
            .await?)
    }

    pub async fn delete_event(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        event_id: &str,
    ) -> Result<CalendarResult<()>, CalendarClientError> {
        Ok(self
            .provider()?
            .delete_event(credentials, calendar_id, event_id)
            .await?)
    }

    pub async fn find_free_slots(
        &self,
        credentials: &CalendarCredentials,
        calendar_ids: &[String],
        options: &FindFreeSlotsOptions,
    ) -> Result<CalendarResult<FreeBusyResult>, CalendarClientError> {
        Ok(self
            .provider()?
            .find_free_slots(credentials, calendar_ids, options)
            .await?)
    }
}

#[derive(Debug)]
pub enum CalendarClientError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    Provider(CalendarError),
}

impl From<CalendarError> for CalendarClientError {
    fn from(error: CalendarError) -> Self {
        Self::Provider(error)
    }
}

impl fmt::Display for CalendarClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for CalendarClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}
