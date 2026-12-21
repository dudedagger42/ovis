import { useRef, useState } from "react";
import { useT } from "../lib/i18n.ts";
import { userErrorMessage, type UserError } from "../lib/userError.ts";
import { Button } from "./ui/Button.tsx";
import { UiDialog, UiDialogBody, UiDialogFooter, UiDialogHeader, UiDialogTitle } from "./ui/Dialog.tsx";

export function RenameDialog({ title, field, initial, placeholder, maxLength, required, onDraft, onClose, onCancel, onSave }: { title: string; field: string; initial: string; placeholder?: string; maxLength: number; required?: string; onDraft?: (value: string) => void; onClose: () => void; onCancel?: () => void; onSave: (label: string) => Promise<void> }) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UserError | null>(null);
  return (
    <UiDialog open onClose={onClose} busy={busy} aria-label={title} initialFocus={input}>
      <form
        className="pane-rename-form flex min-h-0 flex-1 flex-col gap-[var(--space-3)]"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          if (required !== undefined && value.trim() === "") { setError({ message: required, detail: null }); return; }
          setBusy(true);
          void onSave(value.trim()).then(onClose, (reason) => { setError(userErrorMessage(reason)); setBusy(false); });
        }}
      >
        <UiDialogHeader><UiDialogTitle>{title}</UiDialogTitle></UiDialogHeader>
        <UiDialogBody>
          <label className="field mb-0">
            <span className="field-label">{field}</span>
            <input
              ref={input}
              className="input [@media(pointer:coarse)]:h-[var(--touch-target)] [@media(pointer:coarse)]:min-h-[var(--touch-target)]"
              value={value}
              placeholder={placeholder}
              disabled={busy}
              maxLength={maxLength}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => { setValue(event.target.value); onDraft?.(event.target.value); }}
            />
          </label>
          {error && <p role="alert">{error.message}{error.detail !== null && <><br /><code>{error.detail}</code></>}</p>}
        </UiDialogBody>
        <UiDialogFooter>
          <Button className="[@media(pointer:coarse)]:min-h-[var(--touch-target)]" disabled={busy} onClick={onCancel ?? onClose}>{t("Cancel")}</Button>
          <Button variant="primary" type="submit" className="[@media(pointer:coarse)]:min-h-[var(--touch-target)]" disabled={busy}>{t("Save")}</Button>
        </UiDialogFooter>
      </form>
    </UiDialog>
  );
}
