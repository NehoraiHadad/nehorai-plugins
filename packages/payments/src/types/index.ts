/**
 * @nehorai/payments - Type Exports
 *
 * Central export for all payment system types.
 */

// Core payment types
export type {
  PaymentProvider,
  TransactionType,
  TaxInvoiceStatus,
  PaymentMethodType,
  CardBrand,
  PaymentAmount,
  CurrencyConversion,
  CreatePaymentIntentParams,
  PaymentIntentResult,
  AuthorizePaymentParams,
  AuthorizationResult,
  CapturePaymentParams,
  CaptureResult,
  VoidPaymentParams,
  VoidResult,
  RefundParams,
  RefundResult,
  PaymentMetadata,
  ProviderMetadata,
  ProviderHealthStatus,
  PaymentErrorCode,
  PaymentError,
  SubscriptionStatus,
  SubscriptionInterval,
  CreateSubscriptionParams,
  SubscriptionResult,
  CancelSubscriptionParams,
  CancelSubscriptionResult,
} from './payment-types.js';

// Accounting document types
export type {
  DocumentType,
  DocumentPaymentMethod,
  DocumentLanguage,
  DocumentCustomer,
  DocumentLine,
  IssueDocumentParams,
  IssuedDocument,
  FindDocumentParams,
  DocumentIssueErrorCode,
} from './document-types.js';

export { DocumentIssueError, isDocumentIssueError } from './document-types.js';

// State machine types
export type {
  TransactionStatus,
  TransactionEvent,
  StateTransitionResult,
} from './state-machine.js';

export {
  TERMINAL_STATES,
  SUCCESS_STATES,
  HOLD_STATES,
  VALID_TRANSITIONS,
  DEFAULT_AUTH_HOLD_DAYS,
  canTransition,
  getNextStatus,
  isTerminalState,
  isSuccessState,
  isHoldState,
  canRefund,
  canCapture,
  canVoid,
  attemptTransition,
  calculateCaptureDeadline,
  isAuthorizationExpired,
} from './state-machine.js';

// Webhook types
export type {
  WebhookStatus,
  WebhookEvent,
  WebhookProcessingResult,
  WebhookAction,
  StripeEventType,
  WebhookVerificationParams,
  WebhookVerificationResult,
  WebhookQueueMessage,
  QueueProcessingResult,
  ReconciliationResult,
  ReconciliationStrategy,
} from './webhook-types.js';

export { STRIPE_EVENT_TO_STATUS } from './webhook-types.js';

// Typed provider results (additive; see provider-result.ts)
export type {
  ProviderErrorKind,
  ReadErrorKind,
  MutationErrorKind,
  ProviderError,
  ProviderResult,
  ReadResult,
  MutationResult,
  Listing,
  Lookup,
  LookupTiming,
  ProviderPaymentStatus,
  RecurringStatus,
  IdempotencyMode,
  OperationCapability,
  OperationCapabilities,
} from './provider-result.js';

export {
  PROVIDER_ERROR_RETRYABLE,
  TERMINAL_RECURRING_STATUSES,
  providerOk,
  providerError,
  lookupPermitsCreate,
  recurringMayBill,
} from './provider-result.js';
