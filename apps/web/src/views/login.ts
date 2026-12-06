import { api } from '../api.ts';
import { el } from '../dom.ts';
import { setState, toast } from '../store.ts';
import { socket } from '../ws.ts';
import { navigate } from '../router.ts';

export function renderLogin(): { el: HTMLElement } {
  const input = el('input', {
    class: 'input',
    attrs: { placeholder: '给自己起个昵称（可留空）', maxlength: '12', autocomplete: 'off' },
  });

  const submit = async (): Promise<void> => {
    try {
      const result = await api.guestLogin(input.value.trim());
      setState({ user: result.user });
      socket.connect(result.token);
      navigate('/lobby');
    } catch (e) {
      toast(e instanceof Error ? e.message : '登录失败');
    }
  };

  const form = el(
    'form',
    {
      class: 'login-card',
      on: {
        submit: (ev) => {
          ev.preventDefault();
          void submit();
        },
      },
    },
    el('div', { class: 'login-mark', text: '♠' }),
    el('h1', { class: 'login-title', text: '德州扑克 Online' }),
    el('p', { class: 'login-sub', text: '无需下载，即开即玩。虚拟金币，仅供娱乐。' }),
    input,
    el('button', { class: 'btn btn-primary btn-block', text: '游客一键进入', attrs: { type: 'submit' } }),
    el('p', { class: 'login-note', text: '首次登录自动发放 100M 金币，签到再得 5M' }),
  );

  return {
    el: el(
      'div',
      { class: 'login-page' },
      form,
      el('footer', { class: 'login-footer', text: '仅限娱乐 · 金币不可提现、不可转让' }),
    ),
  };
}
