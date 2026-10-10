const { createIdfcProvider } = require('./bankTransfer/idfcProvider')
const { createIciciProvider } = require('./bankTransfer/iciciProvider')
const { createIciciCompositeProvider } = require('./bankTransfer/iciciCompositeProvider')
const { toCleanText, maskAccount, validateTransferPayload } = require('./bankTransfer/shared')

const PROVIDER_FACTORIES = {
  IDFC: createIdfcProvider,
  ICICI: createIciciProvider,
  ICICI_COMPOSITE: createIciciCompositeProvider
}

// Per-provider fallback mobile, read straight from env so the disabled/SKIPPED path
// never has to construct a provider (and never warns about the other bank's config).
const FALLBACK_MOBILE_ENV_KEY = {
  IDFC: 'IDFC_MOBILE',
  ICICI: 'ICICI_MOBILE',
  ICICI_COMPOSITE: 'ICICI_COMPOSITE_SENDER_MOBILE'
}

/**
 * Bank transfer facade.
 *
 * Which bank is live is a pure env switch:
 *   BANK_TRANSFER_PROVIDER=IDFC   -> Setup 1
 *   BANK_TRANSFER_PROVIDER=ICICI  -> Setup 2
 *
 * Only one provider is active at a time -- there is no automatic failover, by design.
 * A transfer that has already been handed to a bank must be resolved by status enquiry,
 * not by re-sending it somewhere else.
 */
function createBankTransferService({ env = process.env, logger = console } = {}) {
  const provider = String(env.BANK_TRANSFER_PROVIDER || env.IDFC_PROVIDER || 'IDFC')
    .trim()
    .toUpperCase()

  const enabled = String(
    env.IDFC_DISBURSEMENT_ENABLED ?? env.BANK_TRANSFER_ENABLED ?? 'false'
  )
    .trim()
    .toLowerCase() === 'true'

  let cachedProvider = null

  const getActiveProvider = () => {
    if (cachedProvider) return cachedProvider

    const factory = PROVIDER_FACTORIES[provider]
    if (!factory) {
      throw new Error(
        `Unsupported BANK_TRANSFER_PROVIDER: ${provider}. Supported: ${Object.keys(PROVIDER_FACTORIES).join(', ')}`
      )
    }

    cachedProvider = factory({ env, logger })
    return cachedProvider
  }

  // Business-rule transfer bounds. 0 = unset (no bound). Applies to whichever
  // provider is active, so the same guard covers IDFC and ICICI.
  const minAmount = Math.max(0, Number.parseInt(env.BANK_TRANSFER_MIN_AMOUNT || '0', 10) || 0)
  const maxAmount = Math.max(0, Number.parseInt(env.BANK_TRANSFER_MAX_AMOUNT || '0', 10) || 0)

  const buildValidatedPayload = (input) => {
    const validated = validateTransferPayload(input, {
      providerKey: provider,
      fallbackMobileNumber: toCleanText(env[FALLBACK_MOBILE_ENV_KEY[provider]]),
      minAmount,
      maxAmount
    })

    const requestedMode = toCleanText(input.transferMode)
    return requestedMode ? { ...validated, transferMode: requestedMode.toUpperCase() } : validated
  }

  // Delegates an IDFC-only helper to the active provider. Kept so the existing
  // scripts/test-bank-transfer.js and scripts/debug-bank-transfer.js keep working.
  const delegateProviderMethod = (methodName) => (...args) => {
    const activeProvider = getActiveProvider()
    if (typeof activeProvider[methodName] !== 'function') {
      throw new Error(`${methodName}() is not supported by the ${activeProvider.key} provider`)
    }
    return activeProvider[methodName](...args)
  }

  async function fetchTransferStatus(input = {}) {
    return getActiveProvider().fetchStatus(input)
  }

  // The reference the bank will see for this request, computed without calling the bank, so the
  // caller can record the attempt first and follow an ambiguous answer up by reference. Throws
  // the same validation errors initiateBankTransfer would.
  function resolveTransferReference(input = {}) {
    return buildValidatedPayload(input).idempotencyRef
  }

  async function initiateBankTransfer(input = {}) {
    const payload = buildValidatedPayload(input)

    if (!enabled) {
      return {
        success: true,
        status: 'SKIPPED',
        provider,
        message: 'Bank transfer integration is disabled; skipping live transfer',
        transferReference: payload.idempotencyRef,
        transferMeta: {
          loanId: payload.loanId,
          amount: payload.amount,
          beneficiaryAccountMasked: maskAccount(payload.beneficiaryAccountNumber),
          beneficiaryIFSC: payload.beneficiaryIFSC
        }
      }
    }

    const activeProvider = getActiveProvider()
    const transferResult = await activeProvider.initiate(payload)

    const providerStatus = transferResult.mappedStatus.status
    const success = providerStatus !== 'FAILED'
    const processing = providerStatus === 'PROCESSING'

    const logContext = {
      loanId: payload.loanId,
      transferReference: payload.idempotencyRef,
      providerReference: transferResult.mappedStatus.providerReference,
      amount: payload.amount,
      beneficiaryAccountMasked: maskAccount(payload.beneficiaryAccountNumber),
      beneficiaryIFSC: payload.beneficiaryIFSC
    }

    if (processing) {
      logger.info(`[BANK_TRANSFER] ${activeProvider.key} transfer pending confirmation`, logContext)
    } else if (success) {
      logger.info(`[BANK_TRANSFER] ${activeProvider.key} transfer accepted`, logContext)
    } else {
      logger.warn(`[BANK_TRANSFER] ${activeProvider.key} transfer rejected`, logContext)
    }

    return {
      success,
      status: providerStatus,
      provider: activeProvider.key,
      message: transferResult.mappedStatus.providerStatusMessage,
      transferReference: payload.idempotencyRef,
      providerReference: transferResult.mappedStatus.providerReference,
      providerStatusCode: transferResult.mappedStatus.providerStatusCode,
      providerStatusMessage: transferResult.mappedStatus.providerStatusMessage,
      transferMeta: {
        loanId: payload.loanId,
        amount: payload.amount,
        beneficiaryAccountMasked: maskAccount(payload.beneficiaryAccountNumber),
        beneficiaryIFSC: payload.beneficiaryIFSC,
        beneficiaryName: payload.beneficiaryName
      },
      responsePayload: transferResult.responsePayload
    }
  }

  return {
    isEnabled: () => enabled,
    getProvider: () => provider,
    getActiveProvider,
    fetchTransferStatus,
    resolveTransferReference,
    initiateBankTransfer,
    generateIdfcJwtAssertion: delegateProviderMethod('generateIdfcJwtAssertion'),
    exchangeBearerToken: delegateProviderMethod('exchangeBearerToken'),
    encryptRequestPayload: delegateProviderMethod('encryptRequestPayload'),
    decryptRequestPayload: delegateProviderMethod('decryptRequestPayload')
  }
}

module.exports = {
  createBankTransferService
}
