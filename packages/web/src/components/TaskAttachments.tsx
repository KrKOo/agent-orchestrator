// Files staged for a new task (issue #157): pick any files, see name, size, per-file progress and errors, remove or
// retry. The bytes are streamed by the browser (taskAttachments.ts); nothing is read into the page.
import { Plus, RotateCw, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
  type AttachmentItem,
  type AttachmentStatus,
  attachmentsSettled,
  ATTACHMENTS_MAX,
  formatBytes,
  type UploadQueue,
} from "../taskAttachments";

/**
 * What the form needs to know about the staged files. The staged ids are not part of it: the form takes them from
 * `queue.claim()` when the create leaves, so it sends exactly the ids the queue then holds as claimed.
 */
export interface AttachmentState {
  /** False while a file is queued, uploading or failed: the form blocks submit then. */
  settled: boolean;
}

export interface TaskAttachmentsProps {
  /**
   * The draft's upload queue, created by the form. The form keeps it, so the create's outcome (`claim`, `release`,
   * `unclaim`) reaches the queue after this component unmounted; a ref to this component is `null` by then.
   */
  queue: UploadQueue;
  /** The draft's account (`X-Orch-Account`), or `null` until it is known; uploads start once it is. */
  account: string | null;
  onChange(state: AttachmentState): void;
}

const STATUS_TEXT: Record<AttachmentStatus, string> = {
  queued: "Waiting",
  uploading: "Uploading",
  error: "Failed",
  done: "Uploaded",
};

export function TaskAttachments({ queue, account, onChange }: TaskAttachmentsProps) {
  const inputId = useId();
  const labelId = `${inputId}-label`;
  const inputRef = useRef<HTMLInputElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [items, setItems] = useState<AttachmentItem[]>(() => queue.list());
  const [refused, setRefused] = useState(0);

  // The queue reports every change, also the ones it starts itself (an upload settling).
  useEffect(() => queue.subscribe(() => setItems(queue.list())), [queue]);

  useEffect(() => {
    if (account !== null) queue.setAccount(account);
  }, [queue, account]);

  useEffect(() => {
    onChange({ settled: attachmentsSettled(items) });
  }, [items, onChange]);

  // Unmount (a real one, or StrictMode's rehearsal): the draft is abandoned unless a create is in flight.
  useEffect(() => () => queue.dispose(), [queue]);

  const pick = (files: FileList | null) => {
    if (!files) return;
    const added = queue.add(Array.from(files));
    // Every pick answers for itself: an earlier refusal is not shown over a later, accepted one.
    setRefused(files.length - added);
    // Reset so picking the same file again fires `change`.
    if (inputRef.current) inputRef.current.value = "";
  };

  /**
   * Keeps keyboard users in the list when the focused row's controls change or go away: after React rendered the
   * change, focus the first control of the row (`sameRow`: Retry turned into Cancel), else of the next row, else of
   * the previous one, else "Add files".
   */
  const focusAfterRender = (key: string, sameRow: boolean) => {
    queueMicrotask(() => {
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>(".attachment") ?? [])];
      const index = rows.findIndex((row) => row.dataset.key === key);
      const target = (sameRow ? rows[index] : rows[index + 1] ?? rows[index - 1])?.querySelector<HTMLElement>(
        "button:not(:disabled)",
      );
      (target ?? addButtonRef.current)?.focus();
    });
  };

  const remove = (key: string) => {
    queue.remove(key);
    focusAfterRender(key, false);
  };

  const retry = (key: string) => {
    queue.retry(key);
    focusAfterRender(key, true);
  };

  // While the create is in flight the ids may be the task's already: nothing may be added, removed or retried then.
  const locked = queue.claimed;
  const failed = items.filter((i) => i.status === "error").length;
  const uploaded = items.filter((i) => i.status === "done").length;

  return (
    <div className="field" role="group" aria-labelledby={labelId}>
      <span id={labelId}>Attachments</span>
      <p className="small muted">
        Optional. Up to {ATTACHMENTS_MAX} files of any type; each is uploaded when picked and the task gets its reference.
        Files are untrusted data: they do not enter the repository or the model's context on their own.
      </p>
      <div className="row gap wrap">
        {/* A real button: a label is not focusable, so keyboard users could never open the chooser. */}
        <button ref={addButtonRef} type="button" className="btn small" disabled={locked} onClick={() => inputRef.current?.click()}>
          <Plus size={13} aria-hidden />
          Add files
        </button>
        {/* Polite, and one whole sentence at a time: the summary is announced once the reader paused, never over an
            error's alert. Empty while there are no files, so nothing is read out on first render. */}
        <span className="small muted" aria-live="polite" aria-atomic="true">
          {items.length > 0
            ? `${items.length} of ${ATTACHMENTS_MAX} files, ${uploaded} uploaded${failed > 0 ? `, ${failed} failed` : ""}`
            : ""}
        </span>
        {/* Visually hidden, not `hidden`: the input stays in the form so the chooser opens from it. */}
        <input
          ref={inputRef}
          id={inputId}
          className="sr-only"
          type="file"
          multiple
          tabIndex={-1}
          aria-hidden
          onChange={(e) => pick(e.target.files)}
        />
      </div>
      {refused > 0 && (
        <p className="error" role="alert">
          {refused} file{refused === 1 ? "" : "s"} not added: a task takes at most {ATTACHMENTS_MAX} files.
        </p>
      )}
      {items.length > 0 && (
        <ul className="attachments" aria-labelledby={labelId} id={`${inputId}-list`} ref={listRef}>
          {items.map((item) => (
            <li key={item.key} className="attachment" data-key={item.key}>
              {/* A file name is untrusted text: React escapes it; `title` shows the full name. */}
              <span className="attachment-name" title={item.file.name}>
                {item.file.name}
              </span>
              <span className="small muted attachment-size">{formatBytes(item.file.size)}</span>
              <AttachmentRow item={item} disabled={locked} onRetry={() => retry(item.key)} onRemove={() => remove(item.key)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AttachmentRow({
  item,
  disabled,
  onRetry,
  onRemove,
}: {
  item: AttachmentItem;
  /** The create is in flight: the row's controls are off, the ids may be the task's already. */
  disabled: boolean;
  onRetry(): void;
  onRemove(): void;
}) {
  const labelId = useId();
  const name = item.file.name;
  const removeButton = (
    <button
      type="button"
      className="icon-btn"
      aria-label={`Remove ${name}`}
      title="Remove"
      disabled={disabled}
      onClick={onRemove}
    >
      <X size={14} aria-hidden />
    </button>
  );
  if (item.status === "uploading" || item.status === "queued") {
    // Null progress: the browser has not reported a computable length, so the bar is indeterminate and no percentage
    // is shown; a definite 0% would be a claim the browser never made.
    const percent = item.progress === null ? null : Math.round(item.progress * 100);
    const text = `${STATUS_TEXT[item.status]}${percent === null ? "" : ` ${percent}%`}`;
    return (
      <div className="attachment-controls">
        <progress max={1} value={item.progress ?? undefined} aria-labelledby={labelId} aria-valuetext={text} />
        <span id={labelId} className="small muted attachment-status">
          {text}
        </span>
        <button
          type="button"
          className="icon-btn"
          aria-label={item.status === "uploading" ? `Cancel ${name}` : `Remove ${name}`}
          title={item.status === "uploading" ? "Cancel" : "Remove"}
          disabled={disabled}
          onClick={onRemove}
        >
          <X size={14} aria-hidden />
        </button>
      </div>
    );
  }
  if (item.status === "error") {
    return (
      <div className="attachment-controls">
        <span id={labelId} className="error attachment-status" role="alert">
          {item.error}
        </span>
        <button type="button" className="btn small" disabled={disabled} onClick={onRetry}>
          <RotateCw size={12} aria-hidden />
          Retry
        </button>
        {removeButton}
      </div>
    );
  }
  return (
    <div className="attachment-controls">
      <span id={labelId} className="small muted attachment-status">
        {STATUS_TEXT.done}
      </span>
      {removeButton}
    </div>
  );
}
