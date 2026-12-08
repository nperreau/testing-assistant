import { Modal } from "./Modal.tsx";

interface Tip {
  title: string;
  why: string;
  vague: string;
  better: string[];
}

/** Fixed advice on writing steps the AI can follow: each with a vague step and a better one. */
const TIPS: Tip[] = [
  {
    title: "Don't leave a choice",
    why: "With two options the AI has to guess which one you meant, and a test that guesses doesn't test the same thing every time.",
    vague: "Click on Save or OK",
    better: ['Click "Save"'],
  },
  {
    title: "Name things as they read on the screen",
    why: "The AI finds elements by their text and labels. The exact words, in quotes, point it to the right one.",
    vague: "Click the button to add a file",
    better: ['Click the "Add document" button'],
  },
  {
    title: "Say where, when there are several",
    why: "If the page has many matching buttons or rows, tell it which one: the row, the dialog or the part of the page.",
    vague: 'Click "Edit"',
    better: ['Click "Edit" on the row for alice@example.com'],
  },
  {
    title: "One thing per step",
    why: "Each step gets a limited number of actions, and a failure points at the step it happened in. Short steps fail less and tell you more.",
    vague: "Log in, open the settings and change the language to French",
    better: ["Log in with email {{EMAIL}} and password {{PASSWORD}}", 'Open "Settings"', 'Choose "Français" in the "Language" list'],
  },
  {
    title: "Give the values",
    why: "Write the text to type and the option to pick. Use {{NAME}} for values that change or are secret: they are filled in at run time and kept out of the test file.",
    vague: "Fill in the form",
    better: ['Fill "Title" with Monthly report and "Owner" with {{OWNER}}'],
  },
  {
    title: "Make checks their own step, and say what to see",
    why: "A test passes or fails on its checks. Say what should be on the screen, word for word, rather than “it worked”.",
    vague: "Check that it worked",
    better: ['Check that the message "Document added" is shown'],
  },
  {
    title: "Describe what a person does, not where the mouse goes",
    why: "Positions change with the window size; names and labels don't.",
    vague: "Click the icon at the top right",
    better: ["Open the user menu (the avatar at the top right)"],
  },
  {
    title: "Let the start page open the site",
    why: "The start page above is opened before step 1, so the first step can be the first thing a person does there. With the start page set to /app/:",
    vague: "Go to https://example.com/app/ and wait for it to load",
    better: ['Click "New document"'],
  },
];

export function StepTips({ onClose }: { onClose(): void }) {
  return (
    <Modal title="Tips for writing steps" onClose={onClose} wide>
      <p className="muted small" style={{ marginTop: 0 }}>
        The AI reads each step and acts in the browser until it is done. The more precise a step is, the more often the run does
        what you meant.
      </p>
      <ul className="step-tips">
        {TIPS.map((t) => (
          <li key={t.title}>
            <b>{t.title}</b>
            <p className="muted small">{t.why}</p>
            <div className="tip-example vague">
              <span aria-label="Vague">✗</span>
              <code>{t.vague}</code>
            </div>
            <div className="tip-example better">
              <span aria-label="Better">✓</span>
              <span className="tip-lines">
                {t.better.map((b) => (
                  <code key={b}>{b}</code>
                ))}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </Modal>
  );
}
