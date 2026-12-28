/** @description Chrome 탭 멘션 목록과 검색 처리 */
import type { NativeTab, Wire } from './contracts.js';
import { connect, discover } from './wire.js';

export type MentionTab = {
  browserId: string;
  tabId: string;
  title: string;
  url: string;
  lastAccessed: number;
};

/** @description 연결된 Chrome 프로필의 제어 가능한 탭 조회 */
export async function listMentionTabs(): Promise<MentionTab[]> {
  let profileIds: string[];
  try {
    profileIds = await discover();
  } catch (e) {
    const error = e as Error;
    console.error(`${error.name}\n${error.message}\n${error.stack}`);
    return [];
  }
  const profiles = await Promise.all(profileIds.map(async (profileId) => {
    let wire: Wire | undefined;
    let tabs: NativeTab[];
    try {
      wire = await connect(profileId);
      tabs = await wire.call<NativeTab[]>('tabs.list');
    } catch (e) {
      const error = e as Error;
      console.error(`${error.name}\n${error.message}\n${error.stack}`);
      return [];
    } finally {
      wire?.close();
    }
    return tabs
      .filter((tab) => tab.url && !/^(?:chrome|chrome-untrusted|chrome-extension|devtools):/i.test(tab.url))
      .map((tab) => ({
        browserId: profileId,
        tabId: String(tab.id),
        title: tab.title ?? '',
        url: tab.url!,
        lastAccessed: tab.lastAccessed ?? 0,
      }));
  }));
  return profiles.flat().sort((a, b) => b.lastAccessed - a.lastAccessed);
}

/** @description 검색어에 일치하는 탭 또는 최근 탭 선택 */
export function filterMentionTabs(tabs: MentionTab[], query: string): MentionTab[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return tabs.slice(0, 3);
  return tabs.filter(({ title, url }) => {
    const searchable = `${title} ${url}`.toLocaleLowerCase();
    return words.every((word) => searchable.includes(word));
  });
}

/** @description Chrome 탭의 멘션 URI 생성 */
export function tabMentionUri(tab: MentionTab): string {
  const { browserId, tabId, title, url } = tab;
  const params = new URLSearchParams({ mention: 'tab-v1', browserId, tabId, title, url });
  return `plugin://chrome-io@chrome-io-local?${params}`;
}
