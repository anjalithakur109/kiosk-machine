const db = require('../db');

async function main() {
    const mobileNumber = '9911298047';
    const userRows = await db.query(
        'SELECT id, mobile_number, pan_number, full_name FROM users WHERE mobile_number = ? LIMIT 1',
        [mobileNumber]
    );
    const user = userRows[0];
    if (!user) {
        throw new Error(`User not found for mobile ${mobileNumber}`);
    }

    const existingRows = await db.query(
        'SELECT id FROM offer_decision_audit_logs WHERE mobile_number = ? AND source_context = ? ORDER BY id DESC LIMIT 1',
        [mobileNumber, 'manual_backfill']
    );
    if (existingRows.length) {
        console.log(JSON.stringify({ skipped: true, reason: 'manual_backfill row already exists', id: existingRows[0].id }, null, 2));
        return;
    }

    const underwritingSnapshot = {
        cibilScore: 510,
        incomeValidationStatus: 'AA_SALARY_VERIFIED',
        salaryAmount: 42908.67,
        salarySource: 'ACCOUNT_AGGREGATOR',
        salaryDetectionMode: 'AA_3M_SALARY_KEYWORD_RAW_WEBHOOK',
        salaryCreditCountLast3Months: 3,
        matchedMonthCount: 3,
        latestSalaryAmount: 45218,
        latestSalaryDate: '2026-01-23T10:03:13.0',
        latestSalaryNarration: 'NEFT-HDFCH00755422111-BHARTI AIRTEL SERVICES LIMIT',
        noCurrentOverdue: false,
        goodRepaymentHistoryRecently: false
    };

    const decisionPayload = {
        engineVersion: 'legacy_v1',
        approved: true,
        decisionStatus: 'APPROVED',
        amount: 10000,
        offeredAmount: 10000,
        ruleCode: 'BASE_TIER_15K',
        reason: 'Score between 510 and 599 or score unavailable',
        score: 510,
        checks: {
            noCurrentOverdue: false,
            goodRepaymentHistoryRecently: false
        }
    };

    const metadata = {
        route: 'manual_backfill',
        backfillReason: 'Inserted from validated historical analysis for 9911298047',
        bureauStatus: 'SUCCESS',
        latestCreditBureauCheckId: 171,
        fallbackFromEngine: 'finncube_v2',
        finncubeMissingFields: [
            'settlementLast3Months',
            'defaultLast3Months',
            'overdueAmountLast3Months'
        ]
    };
    const decisionBasisSummary = 'Decision captured from manual_backfill using legacy_v1. Final status: APPROVED. Offered amount: Rs.10,000. Rule code: BASE_TIER_15K. Primary reason: Score between 510 and 599 or score unavailable. Credit score considered: 510. AA/Income signal used: salary Rs.42,908.67 from ACCOUNT_AGGREGATOR via AA_3M_SALARY_KEYWORD_RAW_WEBHOOK. Engine fallback applied from finncube_v2 to legacy_v1. Missing fields affecting decision: settlementLast3Months, defaultLast3Months, overdueAmountLast3Months. Bureau status at decision time: SUCCESS.';

    const result = await db.execute(
        `INSERT INTO offer_decision_audit_logs (
            user_id,
            mobile_number,
            pan_number,
            source_context,
            engine_version,
            approved,
            offered_amount,
            decision_status,
            rule_code,
            reason,
            decision_basis_summary,
            segment_code,
            product_code,
            credit_score,
            salary_amount,
            salary_source,
            salary_detection_mode,
            underwriting_snapshot,
            decision_payload,
            shadow_decision_payload,
            metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            user.id,
            user.mobile_number,
            user.pan_number,
            'manual_backfill',
            'legacy_v1',
            1,
            10000,
            'APPROVED',
            'BASE_TIER_15K',
            'Score between 510 and 599 or score unavailable',
            decisionBasisSummary,
            null,
            null,
            510,
            42908.67,
            'ACCOUNT_AGGREGATOR',
            'AA_3M_SALARY_KEYWORD_RAW_WEBHOOK',
            JSON.stringify(underwritingSnapshot),
            JSON.stringify(decisionPayload),
            null,
            JSON.stringify(metadata)
        ]
    );

    console.log(JSON.stringify({
        inserted: true,
        insertId: result.insertId,
        userId: user.id,
        mobileNumber: user.mobile_number,
        panNumber: user.pan_number
    }, null, 2));
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
