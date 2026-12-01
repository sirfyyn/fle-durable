/**
 * Besitzer' Entscheidungsbuch fest in Ginnys Systemkopf (Besitzer 01.12.2026, Nr. 1463; Vorschlag Wissen und Gedächtnis N3).
 *
 * Befund 01.12.: Der Runner rief `entscheidungen.*` nirgends auf; die Regel stand nur im Regelwerk („vor FYOS-Antworten
 * entscheidungen.aktuell“). Dieser Abschnitt holt `entscheidungen.aktuell {fuer: persona}` (Kern der Fassung v2 plus
 * Nachträge, höchstens rund 5.200 Zeichen) und stellt ihn als festen Abschnitt in den Kopf. Fest heißt: Der Text ändert sich
 * nur beim Erneuern (Vorgabe alle 6 Stunden), sonst bleibt er Zeichen für Zeichen gleich und der Prompt-Cache hält.
 *
 * Schalter: `pi_durable.entscheidungsbuch.an` (Vorgabe aus; auf Hauptserver FYOS_ENTSCHEIDUNGSBUCH=1 in fyos-pi-durable.service),
 * `erneuern_ms`. Ohne Hub oder ohne Antwort fehlt der Abschnitt; der letzte gute Stand bleibt stehen, bis ein neuer kommt.
 */
import { abschnitt as section } from '../lauf/index.js';

export const ERNEUERN_MS = 6 * 3600 * 1000;
export const MAX_ZEICHEN = 6000;
export const FRIST_MS = 8000;

/** Der Text des Abschnitts aus der Antwort von `entscheidungen.aktuell` (oder null). */
export function abschnittText(antwort) {
  const t = antwort?.ok !== false ? antwort?.result?.text : null;
  if (typeof t !== 'string' || !t.trim()) return null;
  return [
    'Besitzer\' geltende Entscheidungen (Entscheidungsbuch; sie gehen allem anderen vor, auch dem Regelwerk oben). Ganz:',
    'hub_aufrufen entscheidungen.regeln; gezielt suchen: wissen.suchen mit gruppen ["entscheidungen"].',
    t.trim().slice(0, MAX_ZEICHEN),
  ].join('\n');
}

/**
 * @param {{ hub?: { aufrufen: Function }, cfg?: object, jetzt?: () => number }} opts
 */
export function entscheidungsbuchAbschnitt({ hub, cfg = {}, jetzt = () => Date.now() } = {}) {
  const einst = cfg?.pi_durable?.entscheidungsbuch ?? {};
  const an = einst.an === true;
  const erneuernMs = Number(einst.erneuern_ms ?? ERNEUERN_MS);
  let text = null;
  let geholt = 0;
  let laeuft = null;

  async function erneuern() {
    try {
      const a = await hub.aufrufen('entscheidungen.aktuell', { fuer: 'persona' }, {
        ansicht: 'voll',
        timeoutMs: FRIST_MS,
        kopf: { 'X-Hub-Caller': 'persona-runner', 'X-Hub-Art': 'abfrage' },
      });
      const neu = abschnittText(a);
      if (neu) text = neu;
    } catch {
      // Hub weg: der letzte gute Stand bleibt; nächster Versuch nach erneuernMs
    } finally {
      geholt = jetzt();
      laeuft = null;
    }
  }

  return section(
    'entscheidungsbuch',
    async () => {
      if (!an || !hub || typeof hub.aufrufen !== 'function') return undefined;
      if (text === null || jetzt() - geholt > erneuernMs) {
        laeuft ??= erneuern();
        await laeuft;
      }
      return text ?? undefined;
    },
    { tag: false },
  );
}
