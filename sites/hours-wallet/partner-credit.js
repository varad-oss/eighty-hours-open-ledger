// An answer that credits the translation partner when that partner was never contacted is corrected by the page's code.
// The model writes the answer, so its word is not proof that Lingo Bridge was asked; only the runtime's contact is.

/** The one partner the wallet credits by name for words it shows. */
export const TRANSLATOR = Object.freeze({ host: "lingo-bridge-271272218381.us-central1.run.app", name: /lingo[\s_-]*bridge/i });

/**
 * Watch an engine's turns, and add a note to an answer that names the translator without having contacted it.
 *
 * @param {any} engine - The runtime engine. Its `runTurn` and `resolveRemote` are wrapped.
 * @param {() => string} note - The sentence to add, in the page's language.
 */
export function checkTranslatorCredit(engine, note) {
  let contacted = false;
  const resolveRemote = engine.resolveRemote.bind(engine);
  const runTurn = engine.runTurn.bind(engine);
  engine.resolveRemote = async (/** @type {any[]} */ ...args) => {
    const session = await resolveRemote(...args);
    contacted ||= new URL(String(args[0]), "https://this-page.invalid").host === TRANSLATOR.host;
    return session;
  };
  engine.runTurn = async (/** @type {any[]} */ ...args) => {
    contacted = false;
    const result = await runTurn(...args);
    if (!contacted && TRANSLATOR.name.test(result?.text ?? "")) {
      result.text = `${result.text}\n\n${note()}`;
    }
    return result;
  };
}
