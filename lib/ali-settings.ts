// Configurações da Ali de cada nutricionista (sem segredos: pode ser usado no navegador e no servidor).

export type ConsultationMode = 'online' | 'presencial' | 'ambos';

export interface AliSettings {
  /** Nome com que a Ali apresenta a nutricionista, ex.: "Dra. Carla Mendes". */
  displayName: string;
  /** Dias de atendimento (0 = domingo ... 6 = sábado). */
  workDays: number[];
  /** Início e fim do atendimento, "HH:MM". */
  startTime: string;
  endTime: string;
  durationMinutes: number;
  /** Intervalo livre entre uma consulta e a próxima. */
  intervalMinutes: number;
  /** Antecedência mínima para a Ali marcar, em horas. */
  minNoticeHours: number;
  /** Até quantos dias à frente a Ali oferece horários. */
  horizonDays: number;
  mode: ConsultationMode;
  clinicName: string;
  address: string;
  price: string;
  contact: string;
  /** Orientações da nutricionista para a Ali (abordagem, lembretes). */
  guidelines: string;
  /** Resumo da semana por e-mail, toda segunda de manhã. */
  weeklySummary: boolean;
  timezone: string;
}

export const WEEKDAY_NAMES = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

export const ALI_LIMITS = { name: 80, clinic: 120, address: 200, price: 60, contact: 120, guidelines: 800 };

export function defaultAliSettings(displayName = ''): AliSettings {
  return {
    displayName,
    workDays: [1, 2, 3, 4, 5],
    startTime: '08:00',
    endTime: '18:00',
    durationMinutes: 50,
    intervalMinutes: 10,
    minNoticeHours: 12,
    horizonDays: 21,
    mode: 'online',
    clinicName: '',
    address: '',
    price: '',
    contact: '',
    guidelines: '',
    weeklySummary: true,
    timezone: 'America/Sao_Paulo',
  };
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function timeToMinutes(value: string): number {
  const m = TIME_RE.exec(value);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

/** Texto livre seguro: sem quebras exageradas, sem chaves de variável da ElevenLabs e com limite de tamanho. */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[{}]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function intInRange(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** Valida tudo o que chega do formulário; o que for inválido volta ao padrão. */
export function sanitizeAliSettings(input: unknown, base: AliSettings = defaultAliSettings()): AliSettings {
  const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const workDays = Array.isArray(raw.workDays)
    ? [...new Set(raw.workDays.filter((d): d is number => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6))].sort((a, b) => a - b)
    : base.workDays;
  let startTime = typeof raw.startTime === 'string' && TIME_RE.test(raw.startTime) ? raw.startTime : base.startTime;
  let endTime = typeof raw.endTime === 'string' && TIME_RE.test(raw.endTime) ? raw.endTime : base.endTime;
  if (timeToMinutes(endTime) <= timeToMinutes(startTime)) {
    startTime = base.startTime;
    endTime = base.endTime;
  }
  const mode: ConsultationMode = raw.mode === 'presencial' || raw.mode === 'ambos' || raw.mode === 'online' ? raw.mode : base.mode;
  return {
    displayName: raw.displayName === undefined ? base.displayName : cleanText(raw.displayName, ALI_LIMITS.name),
    workDays: workDays.length ? workDays : base.workDays,
    startTime,
    endTime,
    durationMinutes: intInRange(raw.durationMinutes, 15, 180, base.durationMinutes),
    intervalMinutes: intInRange(raw.intervalMinutes, 0, 60, base.intervalMinutes),
    minNoticeHours: intInRange(raw.minNoticeHours, 0, 168, base.minNoticeHours),
    horizonDays: intInRange(raw.horizonDays, 1, 60, base.horizonDays),
    mode,
    clinicName: raw.clinicName === undefined ? base.clinicName : cleanText(raw.clinicName, ALI_LIMITS.clinic),
    address: raw.address === undefined ? base.address : cleanText(raw.address, ALI_LIMITS.address),
    price: raw.price === undefined ? base.price : cleanText(raw.price, ALI_LIMITS.price),
    contact: raw.contact === undefined ? base.contact : cleanText(raw.contact, ALI_LIMITS.contact),
    guidelines: raw.guidelines === undefined ? base.guidelines : cleanText(raw.guidelines, ALI_LIMITS.guidelines),
    weeklySummary: typeof raw.weeklySummary === 'boolean' ? raw.weeklySummary : base.weeklySummary,
    // Fuso fixo por enquanto: todo o atendimento do NutriAli é no horário de Brasília.
    timezone: 'America/Sao_Paulo',
  };
}

/** Contato salvo pela nutricionista para a Ali dela enviar e-mails (ex.: laboratório, colega). */
export interface AliContact { name: string; email: string }

export const MAX_CONTACTS = 50;

const CONTACT_EMAIL_RE = /^[^\s@<>"',;:()\[\]\\]+@[^\s@<>"',;:()\[\]\\]+\.[^\s@<>"',;:()\[\]\\]+$/;

/** Valida a lista de contatos: nome e e-mail válidos, sem e-mail repetido. */
export function sanitizeContacts(input: unknown): AliContact[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const contacts: AliContact[] = [];
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const name = cleanText(raw.name, ALI_LIMITS.name).replace(/\s+/g, ' ');
    const email = typeof raw.email === 'string' ? raw.email.trim().toLowerCase() : '';
    if (!name || email.length > 254 || !CONTACT_EMAIL_RE.test(email) || seen.has(email)) continue;
    seen.add(email);
    contacts.push({ name, email });
    if (contacts.length >= MAX_CONTACTS) break;
  }
  return contacts;
}

/** Sem acento e em minúsculas, para comparar nomes ditos em voz alta. */
export function normalizeName(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const NAME_FILLERS = new Set(['dr', 'dra', 'doutor', 'doutora', 'sr', 'sra', 'senhor', 'senhora', 'o', 'a', 'do', 'da', 'de', 'dos', 'das', 'e']);

/**
 * Procura pessoas pelo nome falado. O nome inteiro igual vence; senão, todas as palavras
 * ditas precisam aparecer no nome. Mais de um resultado significa que a Ali deve perguntar qual.
 */
export function matchByName<T extends { name: string }>(people: T[], spoken: string): T[] {
  const query = normalizeName(spoken);
  if (!query) return [];
  const exact = people.filter((person) => normalizeName(person.name) === query);
  if (exact.length) return exact;
  const words = query.split(' ').filter((word) => !NAME_FILLERS.has(word));
  if (!words.length) return [];
  const wholeWords = people.filter((person) => {
    const name = ` ${normalizeName(person.name)} `;
    return words.every((word) => name.includes(` ${word} `));
  });
  if (wholeWords.length) return wholeWords;
  // A voz às vezes corta o fim do nome: aceita o começo das palavras.
  return people.filter((person) => {
    const name = ` ${normalizeName(person.name)}`;
    return words.every((word) => word.length >= 3 && name.includes(` ${word}`));
  });
}

/** "A, B e C" */
export function joinPt(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} e ${items[items.length - 1]}`;
}

/** "segunda a sexta" quando os dias são seguidos; senão lista os dias. */
export function describeWorkDays(days: number[]): string {
  const sorted = [...days].sort((a, b) => a - b);
  const consecutive = sorted.every((d, i) => i === 0 || d === sorted[i - 1] + 1);
  if (sorted.length >= 3 && consecutive) return `${WEEKDAY_NAMES[sorted[0]]} a ${WEEKDAY_NAMES[sorted[sorted.length - 1]]}`;
  return joinPt(sorted.map((d) => WEEKDAY_NAMES[d]));
}

export function describeMode(mode: ConsultationMode): string {
  return mode === 'online' ? 'online, pelo Google Meet' : mode === 'presencial' ? 'presencial' : 'online (Google Meet) ou presencial';
}

/** Resumo do atendimento lido pela Ali. */
export function describeAttendance(s: AliSettings): string {
  return `${describeWorkDays(s.workDays)}, das ${s.startTime} às ${s.endTime}, consultas de ${s.durationMinutes} minutos, ${describeMode(s.mode)}`;
}

/** Dados do consultório em uma frase; vazio quando nada foi preenchido. */
export function describeClinic(s: AliSettings): string {
  const parts = [
    s.clinicName && `Consultório: ${s.clinicName}`,
    s.mode !== 'online' && s.address && `Endereço: ${s.address}`,
    s.price && `Valor da consulta: ${s.price}`,
    s.contact && `Contato: ${s.contact}`,
  ].filter(Boolean) as string[];
  return parts.join('. ');
}

/** Palavras que acompanham um e-mail na frase e não fazem parte do nome da pessoa. */
const EMAIL_FILLERS = new Set(['paciente', 'pacientes', 'cliente', 'contato', 'email', 'mail', 'gmail', 'com', 'que', 'tem', 'usa', 'ele', 'ela', 'para']);
const EMAIL_IN_TEXT = /[a-z0-9_][a-z0-9._%+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)*/g;
const WITHOUT_EMAIL = /\b(?:que\s+)?(?:esta\s+)?(?:sem|nao\s+(?:tem|possui))\s+(?:o\s+|nenhum\s+)?e[- ]?mail(?:\s+cadastrado)?\b/;

/** Minúsculas e sem acento: a voz escreve "joão@gmail.com" para quem tem joao@gmail.com. */
const foldEmail = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** O nome para comparar. Um nome sem nenhuma letra latina continua sendo ele mesmo, em vez de virar vazio e igual aos outros. */
export const nameKey = (value: string) => normalizeName(value) || value.trim().toLowerCase();

const isExtraWord = (word: string) => NAME_FILLERS.has(word) || EMAIL_FILLERS.has(word);

/** O nome sem tratamento, preposição e palavras que só acompanham o e-mail. */
const coreName = (value: string) => normalizeName(value).split(' ').filter((word) => word && !isExtraWord(word)).join(' ');

/**
 * Quem tem exatamente o nome dito. "da", "de" e "dos" contam: Maria da Silva e Maria Silva são pessoas diferentes. Só caem
 * as palavras das pontas ("a paciente Maria da Silva"), e o nome sem preposição só vale quando ninguém tem o nome inteiro.
 */
function namedExactly<T extends { name: string }>(people: T[], said: string): T[] {
  const words = nameKey(said).split(' ');
  let head = 0;
  while (head < words.length && isExtraWord(words[head])) head++;
  let tail = 0;
  while (tail < words.length - head && isExtraWord(words[words.length - 1 - tail])) tail++;
  for (let cut = 0; cut <= head + tail; cut++) {
    for (let start = Math.max(0, cut - tail); start <= Math.min(head, cut); start++) {
      const name = words.slice(start, words.length - (cut - start)).join(' ');
      const found = name ? people.filter((person) => nameKey(person.name) === name) : [];
      if (found.length) return found;
    }
  }
  const core = coreName(said);
  return core ? people.filter((person) => coreName(person.name) === core) : [];
}

export interface PeopleMatch<T> {
  matches: T[];
  /** O e-mail que veio no pedido, quando veio. */
  email: string | null;
  /** Veio um nome junto do e-mail, mas o cadastro com esse e-mail é de outra pessoa: precisa confirmar antes de usar. */
  otherName: string | null;
  /** Vieram dois ou mais e-mails diferentes: não dá para escolher um sozinha. */
  several: string[] | null;
}

/**
 * Procura pessoas pelo nome, pelo e-mail ou pelos dois juntos ("Ana Souza ana@exemplo.com"), que é como se separa quem tem
 * o mesmo nome. Na dúvida, devolve o que precisa ser perguntado: agir na pessoa errada é pior do que perguntar de novo.
 * - E-mail que não está na lista não vira busca por nome; endereço pela metade só vale com o provedor inteiro ("ana@gmail").
 * - Nome e e-mail que apontam para pessoas diferentes voltam em otherName.
 * - "Ana Souza sem e-mail" é o cadastro com esse nome que não tem e-mail.
 */
export function matchPeople<T extends { name: string; email: string | null }>(people: T[], spoken: string): PeopleMatch<T> {
  const byName = (matches: T[]): PeopleMatch<T> => ({ matches, email: null, otherName: null, several: null });
  let text = foldEmail(spoken);
  const sameWords = people.filter((person) => nameKey(person.name) === nameKey(spoken));
  if (sameWords.length) return byName(sameWords);
  // Nome salvo com o perfil da rede social ("Academia Fit @academiafit"): esse @ é do nome, e não de um endereço.
  const withHandle = text.includes('@') ? matchByName(people.filter((person) => person.name.includes('@')), spoken) : [];
  if (withHandle.length) return byName(withHandle);
  if (!text.includes('@')) {
    if (WITHOUT_EMAIL.test(text)) {
      const rest = text.replace(WITHOUT_EMAIL, ' ');
      const exact = namedExactly(people, rest);
      const core = coreName(rest);
      const named = exact.length ? exact : core ? matchByName(people, core) : people;
      return byName(named.filter((person) => !person.email));
    }
    const named = matchByName(people, spoken);
    // O endereço dito por extenso: "ana underline souza arroba gmail ponto com".
    const dictated = !named.length && /\barroba\b/.test(text)
      ? text.replace(/\s*\barroba\b\s*/g, '@').replace(/\s+ponto\s+/g, '.').replace(/\s+(?:underline|underscore|sublinhado)\s+/g, '_').replace(/\s+(?:traco|hifen)\s+/g, '-')
      : '';
    if (!dictated.match(EMAIL_IN_TEXT)) return byName(named);
    text = dictated;
  }
  text = text.replace(/\s*@\s*/g, '@');
  const said = [...new Set(text.match(EMAIL_IN_TEXT) || [])];
  // Tem arroba, mas não dá para ler um endereço ("maria@"): melhor perguntar do que procurar por "maria".
  if (!said.length) return { matches: [], email: (/\S*@\S*/.exec(text) || [text])[0], otherName: null, several: null };
  const addressOf = (person: T) => (person.email ? foldEmail(person.email) : '');
  const holdersOf = (email: string) => people.filter((person) => {
    const address = addressOf(person);
    return email.slice(email.indexOf('@')).includes('.') ? address === email : address.startsWith(email + '.');
  });
  if (said.length > 1) return { matches: [...new Set(said.flatMap(holdersOf))], email: null, otherName: null, several: said };

  const email = said[0];
  const holders = holdersOf(email);
  const rest = text.split(email).join(' ');
  if (!namedExactly(holders, rest).length) {
    // A voz separa o começo do endereço: "ana souza@exemplo.com" também pode ser anasouza@ ou ana.souza@exemplo.com.
    const [local, domain] = email.split('@');
    const before = text.slice(0, text.indexOf(email)).split(/[^a-z0-9]+/).filter(Boolean).slice(-4);
    const plain = (value: string) => value.replace(/[^a-z0-9]+/g, '');
    const glued = people.filter((person) => {
      const [personLocal, personDomain] = addressOf(person).split('@');
      return personDomain === domain && before.some((_, index) => plain(personLocal) === before.slice(index).join('') + plain(local));
    });
    if (glued.length === 1 && !holders.length) return { matches: glued, email: glued[0].email, otherName: coreName(rest) || local, several: null };
    if (glued.length) return { matches: [...holders, ...glued], email, otherName: null, several: null };
  }
  const core = coreName(rest);
  const exact = namedExactly(people, rest);
  if (!holders.length || (!core && !exact.length)) return { matches: holders, email, otherName: null, several: null };
  // O nome é procurado na lista inteira e só serve se o e-mail também for dessa pessoa: "Gabriel" com o e-mail da Gabriela,
  // havendo um Gabriel na lista, volta como pergunta.
  const called = exact.length ? exact : matchByName(people, core);
  const named = holders.filter((person) => called.includes(person));
  if (!named.length) return { matches: holders, email, otherName: core || nameKey(rest), several: null };
  return { matches: named, email, otherName: null, several: null };
}

/** Como dizer cada pessoa da lista: só o nome; quando o nome se repete, o nome com o e-mail, que é o que separa uma da outra. */
export function personLabels(people: { name: string; email: string | null }[]): string[] {
  const keys = people.map((person) => nameKey(person.name));
  const times = new Map<string, number>();
  for (const key of keys) times.set(key, (times.get(key) || 0) + 1);
  return people.map((person, index) => ((times.get(keys[index]) || 0) > 1 ? `${person.name} (${person.email || 'sem e-mail'})` : person.name));
}
