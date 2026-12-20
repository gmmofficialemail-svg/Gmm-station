import { createHmac, timingSafeEqual } from 'node:crypto';

/** GMM-owned webhook signature verification; no provider-specific API client. */
export function verifyGmmWebhook({ rawBody, headers, sharedSecret, nowSeconds=Math.floor(Date.now()/1000), toleranceSeconds=300 }) {
  if (!(typeof rawBody==='string' || Buffer.isBuffer(rawBody))) throw new Error('GMM_WEBHOOK_RAW_BODY_REQUIRED');
  if (typeof sharedSecret!=='string' || !sharedSecret.length) throw new Error('GMM_WEBHOOK_SECRET_REQUIRED');
  const get=name=>{ if (headers && typeof headers.get==='function') return headers.get(name); const key=Object.keys(headers??{}).find(k=>k.toLowerCase()===name); return key?headers[key]:undefined; };
  const id=get('webhook-id'), timestampText=get('webhook-timestamp'), signatureHeader=get('webhook-signature');
  if (typeof id!=='string' || !id || typeof timestampText!=='string' || !/^\d+$/.test(timestampText) || typeof signatureHeader!=='string') throw new Error('GMM_WEBHOOK_HEADERS_INVALID');
  const timestamp=Number(timestampText);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds-timestamp)>toleranceSeconds) throw new Error('GMM_WEBHOOK_TIMESTAMP_OUT_OF_RANGE');
  const body=Buffer.isBuffer(rawBody)?rawBody.toString('utf8'):rawBody;
  const signed=`${id}.${timestampText}.${body}`;
  const expected=`v1,${createHmac('sha256',Buffer.from(sharedSecret,'utf8')).update(signed,'utf8').digest('base64')}`;
  const valid=signatureHeader.split(' ').filter(Boolean).some(candidate=>{const a=Buffer.from(candidate),b=Buffer.from(expected);return a.length===b.length && timingSafeEqual(a,b);});
  if (!valid) throw new Error('GMM_WEBHOOK_SIGNATURE_INVALID');
  let event; try { event=JSON.parse(body); } catch { throw new Error('GMM_WEBHOOK_BODY_INVALID'); }
  if (!event || event.type!=='event' || event.id!==id) throw new Error('GMM_WEBHOOK_EVENT_MISMATCH');
  return Object.freeze({verified:true,event});
}

/** Signature-first durable inbox boundary. Provider is a GMM-configured source label. */
export class VerifiedWebhookInbox {
  constructor({ repository, secretProvider, clock=()=>Date.now() }) { if (!repository || typeof secretProvider!=='function') throw new Error('WEBHOOK_INBOX_DEPENDENCIES_REQUIRED'); this.repo=repository; this.secretProvider=secretProvider; this.clock=clock; }
  async acceptInstitution({ headers, rawBody, provider='institution' }) {
    if (!/^[a-z][a-z0-9_-]{1,63}$/.test(provider)) throw new Error('GMM_WEBHOOK_PROVIDER_INVALID');
    const secret=await this.secretProvider(provider); if (!secret) throw new Error('WEBHOOK_SECRET_NOT_CONFIGURED');
    const verified=verifyGmmWebhook({headers,rawBody,sharedSecret:secret,nowSeconds:Math.floor(this.clock()/1000)});
    const event=verified.event;
    if (!verified.verified || !event?.id || !event.type) throw new Error('WEBHOOK_EVENT_INVALID');
    return this.repo.insertIfAbsent({provider,eventId:event.id,eventType:event.type,providerObjectId:event.data?.id??null,rawPayload:event,signatureVerifiedAt:new Date(this.clock()).toISOString()});
  }
  async processNext(handler) {
    if (typeof handler!=='function') throw new Error('WEBHOOK_HANDLER_REQUIRED');
    const item=await this.repo.claimNext(); if (!item) return null;
    try { const result=await handler(item); await this.repo.markProcessed(item.provider,item.eventId,item.claimToken); return {eventId:item.eventId,result}; }
    catch (error) { await this.repo.markFailed(item.provider,item.eventId,String(error?.message??'PROCESSING_FAILED'),item.claimToken); throw error; }
  }
}
