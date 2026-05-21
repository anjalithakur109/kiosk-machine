const server = require('./backend/server.js');
console.log('calculateLoanBreakdown:', server.calculateLoanBreakdown({
    sanctionedAmount: 11000,
    tenureDays: 15,
    interestPerDay: 0.01,
    processingFeeRate: 0.1
}));
