/**
 * connect routes -- the identity agent's side of "connect your .me" on this machine's door. Thin on purpose: the rule
 * lives in modules/NetGetX/Auth/connectCheckAuth.ts (and meProofV2.ts), where it is tested.
 *
 * Never log the X-Me-Proof header or the answer's identity here (same rule as setupSession.js).
 */
import express from "express";
import { answerCheckAuthV2, CONNECT_CHECK_AUTH_PATH } from "../../../../modules/NetGetX/Auth/connectCheckAuth.ts";
import { createNonceBook } from "../../../../modules/NetGetX/Auth/meProofV2.ts";
import { GatewayClaimsManager } from "../../../../modules/NetGetX/Auth/GatewayClaimsManager.ts";
import { getMainServerName } from "../../../../kernel/netgetMonadProcess.ts";

const router = express.Router();
const useNonce = createNonceBook();

router.get(CONNECT_CHECK_AUTH_PATH, async (req, res) => {
    const rawQuery = String(req.originalUrl || '').includes('?') ? String(req.originalUrl).slice(String(req.originalUrl).indexOf('?') + 1) : '';
    const answer = await answerCheckAuthV2({
        header: req.get('x-me-proof') || null,
        method: req.method,
        path: req.path,
        rawQuery,
        proto: req.get('x-forwarded-proto') || req.protocol,
        host: req.get('host'),
        origin: req.get('origin') || null,
        mainServerName: getMainServerName(),
        claims: new GatewayClaimsManager(undefined, { ledger: false }).read(),
        useNonce,
    });
    res.set('Cache-Control', 'no-store');
    res.status(answer.status).json(answer.body);
});

export default router;
