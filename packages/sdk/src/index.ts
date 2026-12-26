/**
 * Fundable Stellar SDK
 *
 * TypeScript SDK for interacting with Fundable Protocol smart contracts on Stellar.
 */

export const VERSION = "0.2.0";

// Re-export generated types for Payment Stream
export * from "./generated/payment-stream/src/index.js";
export {
  Stream as PS_Stream,
  StreamStatus as PS_StreamStatus,
  StreamMetrics as PS_StreamMetrics,
  ProtocolMetrics as PS_ProtocolMetrics,
} from "./generated/payment-stream/src/index.js";

// Re-export generated types for Distributor
export {
  UserStats,
  TokenStats,
  DistributionHistory,
} from "./generated/distributor/src/index.js";

// Re-export generated types for Planter
export { PlanterInfo, ReferralInfo } from "./generated/planter/src/index.js";

// Export operation registry client and utilities
export * from "./OperationRegistryClient.js";

// Export high-level clients
export * from "./PaymentStreamClient.js";
export {
  DistributorClient,
  type AddressParam as DistributorAddressParam,
} from "./DistributorClient.js";
export {
  PlanterClient,
  type AddressParam as PlanterAddressParam,
} from "./PlanterClient.js";
export {
  CampaignFundingClient,
  CampaignFundingErrors,
  type AddressParam as CampaignFundingAddressParam,
  type Campaign,
  type CampaignStatus,
} from "./CampaignFundingClient.js";
export * from "./CarbonCreditClient.js";
export * from "./ImpactNFTClient.js";
export * from "./nft-milestone.js";
export * from "./SpeciesProofClient.js";
export * from "./utils/checked-math.js";
export * from "./CampaignInsuranceClient.js";
export * from "./CampaignDiversityClient.js";
export * from "./CampaignEscrowClient.js";

// Export deployment module, disambiguating names also exported by generated bindings.
export { ContractDeployer } from "./deployer/ContractDeployer.js";
export * from "./deployer/errors.js";
// Deployment registry (issue #218). Additive: existing deployer exports are unchanged.
export {
  DeploymentRegistry,
  DeploymentRegistryError,
  isDeploymentRegistryError,
  DEFAULT_DEPLOYMENT_REGISTRY_OPTIONS,
  type NetworkScopedRef,
  type DeploymentRecord,
  type DeploymentLifecycleState,
  type DeploymentRegistryOptions,
  type DeploymentRegistryErrorCode,
  type DeploymentRecordInput,
  type DeploymentTransitionInput,
  type DeploymentRegistryQuery,
  type DeploymentRegistryClock,
} from "./deployer/DeploymentRegistry.js";
export {
  type ContractDeployResult,
  type Deployer,
  type DeployerAccount,
  type DeployerConfig,
  type FeeEstimate,
  type Signer as DeployerSigner,
  type SigningCallback as DeployerSigningCallback,
  type StellarNetwork,
  type WasmUploadResult,
} from "./deployer/types.js";

// Export utility modules
export * from "./utils/batchDistribution.js";
export * from "./utils/events.js";
export * from "./utils/soroban-transaction-helper.js";
export * from "./utils/SorobanEventParser.js";
// Canonical contract-event domain mappings (issue #219) and deterministic
// projection replay across event-schema versions (issue #220). Additive:
// existing event parser exports are unchanged.
export {
  EventDomainMapper,
  EventMappingError,
  isEventMappingError,
  SUPPORTED_EVENT_SCHEMA_VERSIONS,
  type EventSchemaVersion,
  type EventDomain,
  type CanonicalEvent,
  type UnknownEventRecord,
  type EventMappingResult,
  type EventDomainProjection,
  type EventMappingErrorCode,
} from "./utils/EventDomainMapper.js";
export {
  ProjectionReplayEngine,
  ProjectionReplayError,
  isProjectionReplayError,
  type ProjectionReplayOptions,
  type ProjectionReplayReport,
  type ProjectionReplayMismatch,
  type ProjectionReplayStatus,
  type ProjectionReplayErrorCode,
  type ProjectionReducer,
} from "./utils/ProjectionReplayEngine.js";
export {
  type SchemaFieldType,
  type FieldDefinition,
  type EventSchemaDefinition,
  type RawContractEvent,
  type EventPartition as EventValidationPartition,
  type ValidationResult as EventValidationResult,
  type ValidatedContractEvent,
  EVENT_SCHEMAS,
  registerDeployment,
  unregisterDeployment,
  isKnownDeployment,
  clearDeployments,
  registerDeploymentEventSchema,
  unregisterDeploymentEventSchema,
  listDeploymentEventSchemas,
  clearDeploymentEventSchemas,
  registerEventSchema,
  getEventSchema,
  resolveSchemaVersion,
  validateContractEvent,
  validateContractEventVersioned,
  assertBackwardCompatibility,
} from "./utils/event-validator.js";
export * from "./utils/networkDetection.js";
export * from "./utils/streamHistory.js";
export * from "./utils/BalanceWatcher.js";
export * from "./utils/transactions.js";
export {
  GasEstimator,
  estimateSorobanGas,
  type GasEstimate,
  type GasEstimatorOptions,
  type GasEstimatorRpc,
  type GasPriceRecommendation,
  type GasResourceLimits,
  type CongestionLevel as GasEstimatorCongestionLevel,
} from "./utils/GasEstimator.js";
export * from "./utils/rpcConnectionOptions.js";
// Bounded queues and concurrency for event consumers (issue #222). Additive:
// existing RPC/event utilities are unchanged.
export {
  BoundedEventQueue,
  BoundedQueueError,
  isBoundedQueueError,
  DEFAULT_BOUNDED_QUEUE_OPTIONS,
  type BoundedQueueOptions,
  type BoundedQueueStats,
  type BoundedQueueErrorCode,
  type BoundedQueueState,
  type QueueOverflowPolicy,
} from "./utils/BoundedEventQueue.js";
export {
  TransactionResubmissionManager,
  TransactionResubmissionError,
  isTransactionResubmissionError,
  DEFAULT_RESUBMISSION_OPTIONS,
  type TransactionResubmissionOptions,
  type TransactionResubmissionResult,
  type TransactionResubmissionStatus,
  type TransactionStatusLookup,
  type TransactionStatusLookupResult,
  type TransactionStatusLookupOutcome,
  type TransactionResubmissionErrorCode,
} from "./utils/transactionResubmission.js";

// Export security and operational modules (issues #106-#109)
export {
  AuditLogger,
  AccessController,
  PrivilegedActionRecorder,
  AuditError,
  DEFAULT_ACCESS_POLICY,
  sanitizeMetadata,
  type AuditOutcome,
  type AuditAction,
  type ActorRole,
  type AuditEventInput,
  type AuditRecord,
  type AuditRecordParams,
  type AccessPolicy,
  type IdGenerator as AuditIdGenerator,
  type AuditLoggerOptions,
  type Clock as AuditClock,
} from "./audit.js";
export {
  RetentionPolicy,
  RetentionManager,
  RetentionError,
  DEFAULT_RETENTION_RULES,
  type PersonalDataCategory,
  type RetentionRule,
  type PersonalRecord,
  type DeletionRequest,
  type DeletionRecord,
  type RetentionClock,
  type RetentionIdGenerator,
} from "./retention.js";
export {
  validateCredentials,
  CredentialError,
  isTestnetRpcUrl,
  isMainnetRpcUrl,
  NETWORK_PASSPHRASES,
  type DeploymentNetwork,
  type DeploymentCredentials,
} from "./deployment-credentials.js";
export {
  runLoadProfile,
  recoveryCheck,
  type LoadProfile,
  type BurstProfile,
  type SoakProfile,
  type LoadProfileSpec,
  type Thresholds,
  type LoadTarget,
  type LoadTestResult,
} from "./load-test.js";
export {
  PROVENANCE_SCHEMA_VERSION,
  PROVENANCE_SIGNATURE_DOMAIN,
  ProvenanceError,
  isProvenanceError,
  normalizeArtifactName,
  computeArtifactSha256,
  computePublicKeyId,
  validateProvenanceStatement,
  canonicalizeProvenanceStatement,
  parseSha256Sums,
  signReleaseProvenance,
  verifyReleaseProvenance,
  assertValidReleaseProvenance,
  type ArtifactDigest,
  type ReleaseProvenanceStatement,
  type ArtifactSignatureEnvelope,
  type TrustedSigner,
  type ProvenanceVerificationPolicy,
  type ProvenanceVerificationResult,
  type ProvenanceErrorCode,
  type SignReleaseProvenanceOptions,
} from "./provenance.js";

// Export deployment promotion pipeline (issue #380)
export {
  PROMOTION_SCHEMA_VERSION,
  PROMOTION_SIGNATURE_DOMAIN,
  PromotionError,
  isPromotionError,
  validatePromotionStatement,
  validatePromotionRecord,
  signPromotionRecord,
  verifyPromotionRecord,
  type PromotionContractEntry,
  type PromotionStatement,
  type SignedPromotionRecord,
  type SignPromotionRecordOptions,
  type PromotionErrorCode,
  type PromotionVerificationResult,
  type PromotionVerificationPolicy,
} from "./promotion.js";
// Export tax reporting utilities (issue #792)
export * from "./tax.js";

// Export error handling utilities
export {
  parseContractError,
  executeWithErrorHandling,
  FundableStellarError,
  CONTRACT_ERRORS,
  type ParsedContractError,
} from "./utils/errors.js";
export * from "./utils/error-catalog.js";

// Export recipes (issue #117)
export * from "./recipes/index.js";
export { type StellarNetwork as RecipeStellarNetwork } from "./recipes/index.js";

// Export SEP-6 transaction status adapter (issue #327)
export * from "./sep6-settlement.js";

// Export SEP-41 token integration conformance suite (issue #329)
export * from "./sep41-conformance.js";

// Export recipient-claimed disbursements (issue #330)
export * from "./claimable-disbursement.js";

// Export protocol fee sponsorship with explicit relayer budgets (issue #331)
export * from "./fee-sponsorship.js";

// Export survival-rate cohorts for planted-tree outcome tracking (issue #345)
export * from "./survival-rate-cohorts.js";

// Export satellite-observation evidence references for campaign verification (issue #347)
export * from "./satellite-evidence.js";

// Export auditable impact calculation engine with reproducible inputs (issue #348)
export * from "./impact-calculation-engine.js";

// Export carbon-credit issuance registry linked to verified campaign outcomes (issue #349)
export * from "./carbon-credit-registry.js";
