/** @description Chrome 140부터는 내장 Base64 변환을 사용하고 137~139에서도 같은 형식을 유지 */
type Base64Bytes = Uint8Array & { toBase64?: () => string };
type Base64Constructor = typeof Uint8Array & { fromBase64?: (value: string) => Uint8Array };

/** @description 바이너리 메시지를 Base64 문자열로 변환 */
export function encodeBase64(bytes: Uint8Array): string {
  const nativeBytes = bytes as Base64Bytes;
  if (nativeBytes.toBase64) return nativeBytes.toBase64();

  const chunkSize = 32_766; // 3의 배수로 나눠 인코딩 결과 연결
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))));
  }
  return chunks.join('');
}

/** @description Base64 메시지의 원본 바이트 복원 */
export function decodeBase64(value: string): Uint8Array {
  const nativeConstructor = Uint8Array as Base64Constructor;
  if (nativeConstructor.fromBase64) return nativeConstructor.fromBase64(value);

  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
