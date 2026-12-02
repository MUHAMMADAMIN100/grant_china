const API_URL = (import.meta as any).env?.VITE_API_URL || 'http://localhost:3001/api';

export type Direction =
  | 'BACHELOR'
  | 'MASTER'
  | 'LANGUAGE'
  | 'LANGUAGE_COLLEGE'
  | 'LANGUAGE_BACHELOR'
  | 'COLLEGE';

export const DIRECTION_LABEL: Record<Direction, string> = {
  BACHELOR: 'Бакалавриат',
  MASTER: 'Магистратура',
  LANGUAGE: 'Языковые курсы',
  LANGUAGE_COLLEGE: 'Языковой + колледж',
  LANGUAGE_BACHELOR: 'Языковой + бакалавриат',
  COLLEGE: 'Колледж',
};

export interface ApplicationPayload {
  fullName: string;
  phone: string;
  email?: string;
  direction: Direction;
  comment?: string;
  programId?: string;
}

const NO_CONNECTION =
  'Нет связи с сервером. Проверьте интернет и нажмите «Отправить заявку» ещё раз — всё, что вы ввели, сохранено.';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 02.12.2026 — клиент видел «Failed to fetch»: сервер на минуту пропадал
 * (перезапуск при выкате), а браузер показывал свой английский текст.
 * Теперь: при обрыве связи — ещё две попытки (через 2 и 4 с), затем понятное
 * сообщение по-русски. fetch падает только когда ответа не было вовсе
 * (сеть, 502 от Railway без CORS), то есть заявка до сервера не дошла.
 */
export async function submitApplication(payload: ApplicationPayload) {
  let res: Response | null = null;
  for (let attempt = 0; attempt < 3 && !res; attempt++) {
    if (attempt) await sleep(2000 * attempt);
    try {
      res = await fetch(`${API_URL}/applications/public`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {
      res = null;
    }
  }
  if (!res) throw new Error(NO_CONNECTION);
  if (!res.ok) {
    if (res.status === 429) throw new Error('Слишком много попыток подряд. Подождите минуту и отправьте заявку ещё раз.');
    if (res.status >= 500) throw new Error('Сервер временно недоступен. Подождите минуту и отправьте заявку ещё раз — всё, что вы ввели, сохранено.');
    const data = await res.json().catch(() => ({}));
    const msg = Array.isArray(data.message) ? null : data.message;
    throw new Error(typeof msg === 'string' && msg ? msg : 'Не удалось отправить заявку. Проверьте поля формы и попробуйте ещё раз.');
  }
  return res.json();
}
