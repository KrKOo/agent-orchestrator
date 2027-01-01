// Rendered markup of the attachments picker: what the user sees for a given queue state. Static rendering covers
// what is rendered, not what a click does; the queue's behaviour is tested in taskAttachments.test.ts.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskAttachments } from "../src/components/TaskAttachments";
import { ATTACHMENTS_MAX, type AttachmentTransport, createUploadQueue } from "../src/taskAttachments";

const file = (name: string, size = 3) => new File([new Uint8Array(size)], name);

/** A transport whose uploads wait for the test. */
function waitingTransport() {
  const calls: { resolve(result: { id: string }): void; reject(err: Error): void }[] = [];
  const transport: AttachmentTransport = {
    upload() {
      const { promise, resolve, reject } = Promise.withResolvers<{ id: string }>();
      calls.push({ resolve, reject });
      return promise;
    },
    discard: () => Promise.resolve(),
  };
  return { transport, calls };
}

/** Drains the queue's promise chain so that uploads have started and settlements have been applied. */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const queueOf = (transport: AttachmentTransport) => createUploadQueue(transport, { changed() {}, discarded() {} });
const render = (queue: ReturnType<typeof createUploadQueue>, account: string | null = "u1") =>
  renderToStaticMarkup(<TaskAttachments queue={queue} account={account} onChange={() => {}} />);

describe("TaskAttachments markup", () => {
  test("an empty draft offers the picker and names the limit", () => {
    const html = render(queueOf(waitingTransport().transport));
    expect(html).toContain('type="file"');
    expect(html).toContain('multiple=""');
    expect(html).toContain("Add files");
    expect(html).toContain(`Up to ${ATTACHMENTS_MAX} files`);
    // No list and no refusal without files.
    expect(html).not.toContain('class="attachments"');
    expect(html).not.toContain("not added");
  });

  test("a file name is plain text: HTML in a name is escaped in the row and in the title", async () => {
    const { transport } = waitingTransport();
    const queue = queueOf(transport);
    queue.setAccount("u1");
    queue.add([file('<img src=x onerror="alert(1)">.txt')]);
    await tick();
    const html = render(queue);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;.txt");
    // The title attribute carries the same name, escaped for an attribute.
    expect(html).toContain('title="&lt;img src=x onerror=&quot;alert(1)&quot;&gt;.txt"');
  });

  test("rows show name, size and the status of each file: waiting, uploading, failed, uploaded", async () => {
    const { transport, calls } = waitingTransport();
    const queue = queueOf(transport);
    queue.setAccount("u1");
    // Same name twice: two rows, each with its own state.
    queue.add([file("report.bin", 2048), file("report.bin", 5), file("c.bin"), file("d.bin")]);
    await tick();
    calls[0]!.resolve({ id: "id-0" });
    await tick();
    calls[1]!.reject(new Error("File exceeds the limit"));
    await tick();
    const html = render(queue);
    // Sizes, readable, in the rows.
    expect(html).toContain("2.0 KiB");
    expect(html).toContain("5 B");
    // Four rows for four files, two of which share a name.
    expect(html.match(/class="attachment"/g)).toHaveLength(4);
    expect(html.match(/report\.bin/g)?.length).toBeGreaterThanOrEqual(4);
    // Statuses: the first is uploaded, the second failed with the server's message, the third uploads, the fourth waits.
    expect(html).toContain("Uploaded");
    expect(html).toContain("File exceeds the limit");
    expect(html).toContain("Uploading");
    expect(html).toContain("Waiting");
    // A failed row offers Retry; each row offers its remove or cancel control by the file's name.
    expect(html).toContain("Retry");
    expect(html).toContain('aria-label="Remove report.bin"');
    expect(html).toContain('aria-label="Cancel c.bin"');
    expect(html).toContain('aria-label="Remove d.bin"');
  });

  test("an upload without a computable length shows no percentage", async () => {
    const { transport, calls } = waitingTransport();
    const queue = queueOf(transport);
    queue.setAccount("u1");
    queue.add([file("stream.bin")]);
    await tick();
    const html = render(queue);
    expect(html).toContain("Uploading");
    expect(html).not.toContain("%");
    // Indeterminate: no value on the progress element.
    expect(html).not.toMatch(/<progress[^>]*value=/);
  });

  test("the live counter names the files, the uploaded and the failed ones", async () => {
    const { transport, calls } = waitingTransport();
    const queue = queueOf(transport);
    queue.setAccount("u1");
    queue.add([file("a"), file("b"), file("c")]);
    await tick();
    calls[0]!.resolve({ id: "id-0" });
    await tick();
    calls[1]!.reject(new Error("nope"));
    await tick();
    const html = render(queue);
    expect(html).toContain(`3 of ${ATTACHMENTS_MAX} files, 1 uploaded, 1 failed`);
    expect(html).toContain('aria-live="polite"');
  });

  test("files beyond the limit are refused with a message that names the limit", async () => {
    const { transport } = waitingTransport();
    const queue = queueOf(transport);
    queue.setAccount("u1");
    const many = Array.from({ length: ATTACHMENTS_MAX + 2 }, (_, i) => file(`f${i}`));
    // The component's refusal message comes from `add`'s count; the queue enforces the limit.
    expect(queue.add(many)).toBe(ATTACHMENTS_MAX);
    await tick();
    const html = render(queue);
    expect(html.match(/class="attachment"/g)).toHaveLength(ATTACHMENTS_MAX);
    expect(html).toContain(`${ATTACHMENTS_MAX} of ${ATTACHMENTS_MAX}`);
  });

  test("while a create is in flight every control is disabled", async () => {
    const { transport, calls } = waitingTransport();
    const queue = queueOf(transport);
    queue.setAccount("u1");
    queue.add([file("a"), file("b")]);
    await tick();
    calls[0]!.resolve({ id: "id-0" });
    await tick();
    calls[1]!.reject(new Error("nope"));
    await tick();
    expect(queue.claim()).toEqual(["id-0"]);
    const html = render(queue);
    // Add files, Remove and Retry all take `disabled` while claimed.
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) expect(button).toContain('disabled=""');
  });

  test("with no account known nothing is uploaded and the picker still renders", async () => {
    const { transport, calls } = waitingTransport();
    const queue = queueOf(transport);
    queue.add([file("a")]);
    await tick();
    const html = render(queue, null);
    expect(calls).toHaveLength(0);
    expect(html).toContain("Waiting");
    expect(html).toContain("Add files");
  });
});
