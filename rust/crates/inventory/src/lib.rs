//! Inventory, owned reservations, and stock movement history.

mod model;
mod routes;
mod store;

pub use model::{
    Adjustment, AdjustmentKind, Alert, BulkItemResult, BulkUpdateResult, InventoryError, Movement,
    MovementKind, MovementPage, Reservation, ReservationAction, ReserveStock, Stock,
};
pub use routes::{InventoryRoutes, TrustedInventoryClaims};
pub use store::Inventory;
