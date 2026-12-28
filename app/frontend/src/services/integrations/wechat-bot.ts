import {
  requestAccountOperation,
  type WechatBotAction,
  type WechatBotBindRequest,
} from '../http-client.ts';

export function fetchWechatBot(signal: AbortSignal) {
  return requestAccountOperation('wechatBotStatus', { signal });
}

export function beginWechatBinding(body: WechatBotBindRequest) {
  return requestAccountOperation('wechatBotBindStart', { body });
}

export function pollWechatBinding(id: string, signal: AbortSignal, pin?: string, confirm = false) {
  return requestAccountOperation('wechatBotBindPoll', {
    body: { id, pin, confirm },
    signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
  });
}

export function cancelWechatBinding(id: string) {
  return requestAccountOperation('wechatBotBindCancel', { body: { id } });
}

export function manageWechatAccount(
  connectionId: string,
  revision: string,
  action: WechatBotAction,
) {
  return requestAccountOperation('wechatBotManage', { body: { connectionId, revision, action } });
}
