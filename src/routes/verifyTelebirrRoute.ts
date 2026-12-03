import { Router, Request, Response } from 'express';
import { verifyTelebirr, type TelebirrVerificationError } from '../services/verifyTelebirr';
import { refundTelebirrVerificationCredit } from '../middleware/tierGate';
import logger from '../utils/logger';

async function refundFailedVerification(res: Response): Promise<void> {
    try {
        await refundTelebirrVerificationCredit(res);
    } catch (error) {
        logger.error('Could not refund the Telebirr verification credit.', error);
    }
}

export function createVerifyTelebirrRouter(
    verify = (reference: string) => verifyTelebirr(reference, { acceptOwnedRejection: true })
): Router {
    const router = Router();

    router.post('/', async (req: Request, res: Response, next): Promise<void> => {
        const reference: unknown = req.body?.reference;
        if (typeof reference !== 'string' || !reference.trim()) {
            res.status(400).json({ success: false, error: 'Missing reference.' });
            return;
        }

        try {
            const receipt = await verify(reference);
            if (!receipt) {
                res.status(404).json({ success: false, error: 'Receipt not found or could not be processed.' });
                return;
            }
            res.json({ success: true, data: receipt });
        } catch (error) {
            logger.error('Telebirr verification error:', error);
            if (res.headersSent) {
                next(error);
                return;
            }
            await refundFailedVerification(res);
            if (error instanceof Error && error.name === 'TelebirrVerificationError') {
                res.status(502).json({
                    success: false,
                    error: error.message,
                    details: (error as TelebirrVerificationError).details,
                });
                return;
            }

            res.status(500).json({
                success: false,
                error: 'Server error verifying Telebirr receipt.',
                message: error instanceof Error ? error.message : 'Unknown error',
            });
        }
    });

    return router;
}

export default createVerifyTelebirrRouter();
