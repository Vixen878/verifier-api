import { Router, Request, Response } from 'express';
import { verifyTelebirr, type TelebirrVerificationError } from '../services/verifyTelebirr';
import { refundTelebirrVerificationCredit, verificationCreditMetadata } from '../middleware/tierGate';
import logger from '../utils/logger';

export function createVerifyTelebirrRouter(
    verify = (reference: string) => verifyTelebirr(reference, { acceptOwnedRejection: true })
): Router {
    const router = Router();

    router.post('/', async (req: Request, res: Response, next): Promise<void> => {
        const reference: unknown = req.body?.reference;
        if (typeof reference !== 'string' || !reference.trim()) {
            res.status(400).json({ success: false, error: 'Missing reference.', ...verificationCreditMetadata(res) });
            return;
        }

        try {
            const receipt = await verify(reference);
            if (!receipt) {
                res.status(404).json({
                    success: false,
                    error: 'Receipt not found or could not be processed.',
                    ...verificationCreditMetadata(res),
                });
                return;
            }
            res.json({ success: true, data: receipt, ...verificationCreditMetadata(res) });
        } catch (error) {
            logger.error('Telebirr verification error:', error);
            if (res.headersSent) {
                next(error);
                return;
            }
            await refundTelebirrVerificationCredit(res);
            if (error instanceof Error && error.name === 'TelebirrVerificationError') {
                res.status(502).json({
                    success: false,
                    error: error.message,
                    details: (error as TelebirrVerificationError).details,
                    ...verificationCreditMetadata(res),
                });
                return;
            }

            res.status(500).json({
                success: false,
                error: 'Server error verifying Telebirr receipt.',
                message: error instanceof Error ? error.message : 'Unknown error',
                ...verificationCreditMetadata(res),
            });
        }
    });

    return router;
}

export default createVerifyTelebirrRouter();
