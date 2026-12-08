import { createHmac, timingSafeEqual } from 'crypto';
import type { Request, Response } from 'express';

export function verifyMarketWebhook(req: Request, res: Response, body: Buffer, secret: string): boolean {
  const grails = req.get('x-grails-delivery-id') !== undefined;
  if (!secret) {
    res.status(503).json({ success: false, error: 'Webhook signing secret is missing' });
    return false;
  }

  const signature = req.get('x-qn-signature');
  const nonce = req.get('x-qn-nonce');
  const timestamp = req.get('x-qn-timestamp');
  if (signature && /^[a-f0-9]{64}$/i.test(signature) && nonce && timestamp) {
    const mac = createHmac('sha256', secret).update(nonce + timestamp);
    // Grails signs the exact JSON bytes. Preserve legacy QuickNode's UTF-8 conversion.
    const expected = mac.update(grails ? body : body.toString('utf8')).digest();
    if (timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return true;
  }

  res.status(401).json({ success: false, error: 'Invalid webhook signature' });
  return false;
}
