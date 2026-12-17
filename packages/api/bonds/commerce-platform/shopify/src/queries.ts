/**
 * The GraphQL documents this bond sends — CONSTANTS. Every caller value
 * (ids, cursors, search queries, page sizes) is passed as a typed variable,
 * never spliced into these strings.
 *
 * Page sizes keep each query's REQUESTED cost (Shopify sizes a connection by
 * its `first` argument and multiplies nested connections) well under the
 * 1,000-point single-query limit: a product or order list page requests
 * about 770 points. A record with more variants or line items than its page
 * holds is completed with follow-up queries, so results are never truncated.
 *
 * @see https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits
 *
 * @module
 */

/** Largest (and default) product page. */
export const PRODUCT_PAGE_MAX = 20

/** Largest (and default) order page. */
export const ORDER_PAGE_MAX = 20

/** Variants read with each product of a list page. */
export const LIST_VARIANTS_FIRST = 10

/** Variants read with a single product. */
export const GET_VARIANTS_FIRST = 100

/** Variants read per follow-up page. */
export const VARIANTS_PAGE_FIRST = 250

/** Media items read per product; images among them become `images`. */
export const MEDIA_FIRST = 10

/** Line items read with each order of a list page. */
export const LIST_LINE_ITEMS_FIRST = 10

/** Line items read with a single order, and per follow-up page. */
export const GET_LINE_ITEMS_FIRST = 100

const VARIANT_FIELDS = /* GraphQL */ `
  fragment CommerceVariantFields on ProductVariant {
    id
    title
    sku
    price
    inventoryQuantity
  }
`

const PRODUCT_FIELDS = /* GraphQL */ `
  fragment CommerceProductFields on Product {
    id
    handle
    title
    description
    status
    tags
    updatedAt
    media(first: $mediaFirst) {
      nodes {
        ... on MediaImage {
          image {
            url
          }
        }
      }
    }
    variants(first: $variantsFirst) {
      nodes {
        ...CommerceVariantFields
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
  ${VARIANT_FIELDS}
`

const LINE_ITEM_FIELDS = /* GraphQL */ `
  fragment CommerceLineItemFields on LineItem {
    id
    title
    quantity
    sku
    originalUnitPriceSet {
      shopMoney {
        amount
        currencyCode
      }
    }
  }
`

const ORDER_FIELDS = /* GraphQL */ `
  fragment CommerceOrderFields on Order {
    id
    name
    email
    displayFinancialStatus
    displayFulfillmentStatus
    createdAt
    totalPriceSet {
      shopMoney {
        amount
        currencyCode
      }
    }
    lineItems(first: $lineItemsFirst) {
      nodes {
        ...CommerceLineItemFields
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
  ${LINE_ITEM_FIELDS}
`

/** One page of products, plus the shop currency variant prices are in. */
export const LIST_PRODUCTS = /* GraphQL */ `
  query CommerceListProducts(
    $first: Int!
    $after: String
    $query: String
    $variantsFirst: Int!
    $mediaFirst: Int!
  ) {
    shop {
      currencyCode
    }
    products(first: $first, after: $after, query: $query) {
      nodes {
        ...CommerceProductFields
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
  ${PRODUCT_FIELDS}
`

/** One product, plus the shop currency variant prices are in. */
export const GET_PRODUCT = /* GraphQL */ `
  query CommerceGetProduct($id: ID!, $variantsFirst: Int!, $mediaFirst: Int!) {
    shop {
      currencyCode
    }
    product(id: $id) {
      ...CommerceProductFields
    }
  }
  ${PRODUCT_FIELDS}
`

/** A follow-up page of one product's variants. */
export const PRODUCT_VARIANTS_PAGE = /* GraphQL */ `
  query CommerceProductVariantsPage($id: ID!, $first: Int!, $after: String!) {
    product(id: $id) {
      variants(first: $first, after: $after) {
        nodes {
          ...CommerceVariantFields
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
  ${VARIANT_FIELDS}
`

/** One page of orders, newest first. */
export const LIST_ORDERS = /* GraphQL */ `
  query CommerceListOrders($first: Int!, $after: String, $query: String, $lineItemsFirst: Int!) {
    orders(first: $first, after: $after, query: $query, sortKey: PROCESSED_AT, reverse: true) {
      nodes {
        ...CommerceOrderFields
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
  ${ORDER_FIELDS}
`

/** One order. */
export const GET_ORDER = /* GraphQL */ `
  query CommerceGetOrder($id: ID!, $lineItemsFirst: Int!) {
    order(id: $id) {
      ...CommerceOrderFields
    }
  }
  ${ORDER_FIELDS}
`

/** A follow-up page of one order's line items. */
export const ORDER_LINE_ITEMS_PAGE = /* GraphQL */ `
  query CommerceOrderLineItemsPage($id: ID!, $first: Int!, $after: String!) {
    order(id: $id) {
      lineItems(first: $first, after: $after) {
        nodes {
          ...CommerceLineItemFields
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
  ${LINE_ITEM_FIELDS}
`

/** One customer. */
export const GET_CUSTOMER = /* GraphQL */ `
  query CommerceGetCustomer($id: ID!) {
    customer(id: $id) {
      id
      firstName
      lastName
      tags
      defaultEmailAddress {
        emailAddress
      }
      defaultPhoneNumber {
        phoneNumber
      }
    }
  }
`
