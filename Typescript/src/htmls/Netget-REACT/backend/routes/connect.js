/**
 * connect routes -- the identity agent's side of "connect your .me" on this machine's door. Thin on purpose: the rule
 * lives in modules/NetGetX/Auth/connectCheckAuth.ts (and meProofV2.ts), where it is tested.
 *
 * Never log the X-Me-Proof header or the answer's identity here (same rule as setupSession.js).
 */
import express from "express";
import { answerCheckAuthV2, CONNECT_CHECK_AUTH_PATH } from "../../../../modules/NetGetX/Auth/connectCheckAuth.ts";
import { createNonceBook } from "../../../../modules/NetGetX/Auth/meProofV2.ts";
import { answerLocalRuntimes, CONNECT_LOCAL_RUNTIMES_PATH } from "../../../../modules/NetGetX/Auth/connectLocalRuntimes.ts";
import { GatewayClaimsManager } from "../../../../modules/NetGetX/Auth/GatewayClaimsManager.ts";
import { getGatewayRootNamespace, getMainServerName } from "../../../../kernel/netgetMonadProcess.ts";

const router = express.Router();
const useNonce = createNonceBook();

const rawQueryOf = (req) => (String(req.originalUrl || '').includes('?') ? String(req.originalUrl).slice(String(req.originalUrl).indexOf('?') + 1) : '');

router.get(CONNECT_CHECK_AUTH_PATH, async (req, res) => {
    const rawQuery = rawQueryOf(req);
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
        rootNamespace: getGatewayRootNamespace(),
        useNonce,
    });
    res.set('Cache-Control', 'no-store');
    res.status(answer.status).json(answer.body);
});

// This installation's own monads (runtime/localRuntimes.ts), for the root/ view. Owner (or the explicit
// gateway:control:runtimes-read grant) only, through the same agent-signed proof as /connect/check-auth. No loopback
// exemption: public doors reach this backend over loopback too. Never logs the proof or the answer.
router.get(CONNECT_LOCAL_RUNTIMES_PATH, async (req, res) => {
    const answer = await answerLocalRuntimes({
        header: req.get('x-me-proof') || null,
        method: req.method,
        rawQuery: rawQueryOf(req),
        proto: req.get('x-forwarded-proto') || req.protocol,
        host: req.get('host'),
        origin: req.get('origin') || null,
        mainServerName: getMainServerName(),
        claims: new GatewayClaimsManager(undefined, { ledger: false }).read(),
        rootNamespace: getGatewayRootNamespace(),
        useNonce,
    });
    res.set('Cache-Control', 'no-store');
    res.status(answer.status).json(answer.body);
});

export default router;
