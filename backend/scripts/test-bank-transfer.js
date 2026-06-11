require('dotenv').config({ path: __dirname + '/../.env' });
const { createBankTransferService } = require('../services/bankTransferService');

async function testBankTransfer() {
  console.log('Testing Bank Transfer with .env config...');
  
  // IDFC's comment in .env specifically says:
  // "Scope - https://app.my.idfcfirstbank.com/platform/oauth/oauth2/token"
  process.env.IDFC_SCOPE = 'https://app.my.idfcfirstbank.com/platform/oauth/oauth2/token';
  
  // The Audience (aud) in the JWT usually needs to be the token endpoint itself
  process.env.IDFC_AUD = 'https://ent.api.idfcfirstbank.com/api/session-management/v2/token';

  delete process.env.IDFC_CLIENT_SECRET;

  const service = createBankTransferService({ env: process.env, logger: console });

  if (!service.isEnabled()) {
    console.warn('\n⚠️ Bank transfer is disabled. Please set IDFC_DISBURSEMENT_ENABLED=true or BANK_TRANSFER_ENABLED=true in .env');
    return;
  }

  const payload = {
    loanId: 'TEST-' + Date.now(),
    amount: 1, // Rs 1 for testing
    beneficiaryAccountNumber: '4458001500018048', // Replace with actual test account
    beneficiaryIFSC: 'PUNB0445800', // Replace with actual IFSC
    beneficiaryName: 'ravi shekhar',
    mobileNumber: '8986566181'
  };

  console.log('\nInitiating transfer with payload:');
  console.log(payload);

  try {
    console.log('\n[1] Exchanging Bearer Token...');
    const token = await service.exchangeBearerToken();
    console.log('✅ Token Exchange Successful! Token starts with:', token.substring(0, 15) + '...');

    console.log('\n[2] Initiating Fund Transfer API...');
    const result = await service.initiateBankTransfer(payload);
    console.log('\n✅ Transfer Result:');
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error('\n❌ Transfer Failed:');
    console.error(error.message);
    if (error.payload) {
      console.error(JSON.stringify(error.payload, null, 2));
    }
  }
}

testBankTransfer();
