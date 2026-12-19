/** @description 감시 엔진이 실제 동반 파이프 대신 테스트의 메모리 전송 대역을 사용하도록 연결 */
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (resolved.url === new URL('../../../io-live/bridge.mjs', import.meta.url).href) {
    return { url: new URL('./watch-bridge.ts', import.meta.url).href, shortCircuit: true };
  }
  return resolved;
}
