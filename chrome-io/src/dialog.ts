import type { Page } from 'playwright-core';

/** @description 동작 중 열린 대화상자로 인한 대기 교착 방지 */
export async function _runDialogAction(page: Page, action: () => Promise<unknown>): Promise<void> {
  let onDialog: () => void;
  const dialog = new Promise<void>(resolve => { onDialog = resolve; page.once('dialog', onDialog); });
  try {
    await Promise.race([action().then(() => undefined), dialog]);
  } finally {
    page.off('dialog', onDialog!);
  }
}

/** @description 반환값이 없는 입력 동작에 대화상자 대기 해제 적용 */
export function _dialogAction<T extends unknown[]>(page: Page, action: (...args: T) => Promise<void>): (...args: T) => Promise<void> {
  return (...args) => _runDialogAction(page, () => action(...args));
}
