import { el, button } from '../dom.ts';
import { toast } from '../store.ts';
import { topbar } from './topbar.ts';

interface Personality {
  id: string;
  name: string;
  desc: string;
}

const PERSONALITIES: Personality[] = [
  { id: 'P1', name: '温柔姐姐', desc: '轻声细语、鼓励型' },
  { id: 'P2', name: '活力少女', desc: '元气活泼、节奏快' },
  { id: 'P3', name: '优雅御姐', desc: '冷静专业、气场强' },
  { id: 'P4', name: '俏皮小恶魔', desc: '调侃、活泼、爱开玩笑' },
  { id: 'P5', name: '专业竞技', desc: '中性、赛事解说风' },
];

const OUTFITS = [
  { id: 'classic_formal', name: '经典礼服', tag: '默认解锁' },
  { id: 'dealer_uniform', name: '专业荷官制服', tag: '默认解锁' },
  { id: 'vest_shirt', name: '马甲衬衫', tag: '签到解锁' },
  { id: 'festival', name: '节日限定', tag: '活动解锁' },
  { id: 'retro', name: '复古风格', tag: '成就解锁' },
];

export function renderDealer(): { el: HTMLElement; dispose: () => void } {
  let personality = 'P2';
  let outfit = 'dealer_uniform';

  const preview = el('div', { class: 'dealer-preview' });
  const personalityRow = el('div', { class: 'personality-row' });
  const outfitGrid = el('div', { class: 'outfit-grid' });

  const paintPreview = (): void => {
    const p = PERSONALITIES.find((x) => x.id === personality) ?? PERSONALITIES[0];
    const o = OUTFITS.find((x) => x.id === outfit) ?? OUTFITS[0];
    preview.replaceChildren(
      el('div', { class: 'dealer-figure', text: '🂡' }),
      el('div', { class: 'dealer-caption', text: `${p.name} · ${o.name}` }),
      el('div', { class: 'muted small', text: '立绘资源待接入（Spine / 序列帧，ADR-003）' }),
    );
  };

  const paintPersonalities = (): void => {
    personalityRow.replaceChildren(
      ...PERSONALITIES.map((p) =>
        button(p.name, () => {
          personality = p.id;
          paintPersonalities();
          paintPreview();
        }, { class: p.id === personality ? 'btn-primary btn-sm' : 'btn-ghost btn-sm' }),
      ),
    );
  };

  const paintOutfits = (): void => {
    outfitGrid.replaceChildren(
      ...OUTFITS.map((o) => {
        const locked = o.tag !== '默认解锁';
        return el(
          'div',
          { class: `outfit-card ${locked ? 'locked' : ''} ${o.id === outfit ? 'selected' : ''}`.trim() },
          el('div', { class: 'outfit-thumb', text: '👗' }),
          el('div', { class: 'outfit-name', text: o.name }),
          el('div', { class: 'outfit-tag', text: o.tag }),
          locked
            ? el('div', { class: 'muted small', text: '未解锁' })
            : button(o.id === outfit ? '已选择' : '选择', () => {
                outfit = o.id;
                paintOutfits();
                paintPreview();
              }, { class: 'btn-ghost btn-sm' }),
        );
      }),
    );
  };

  paintPersonalities();
  paintOutfits();
  paintPreview();

  const save = button('保存并应用', () => {
    toast('已保存（本地预览；服务端配置接口待接入）');
  }, { class: 'btn-primary' });

  const page = el(
    'div',
    { class: 'page' },
    topbar('dealer'),
    el('h2', { class: 'section-title', text: '荷官设置' }),
    el(
      'div',
      { class: 'dealer-layout' },
      el('section', { class: 'panel' }, preview),
      el(
        'section',
        { class: 'panel dealer-config' },
        el('h3', { class: 'panel-title', text: '性格' }),
        personalityRow,
        el('h3', { class: 'panel-title', text: '服装' }),
        outfitGrid,
        el('h3', { class: 'panel-title', text: '语音' }),
        el('p', { class: 'muted', text: '语音语言可独立于界面语言（PRD FR-I18N-03），语音包按需加载。' }),
        el('div', { class: 'panel-actions' }, save),
      ),
    ),
  );

  return { el: page, dispose: () => {} };
}
