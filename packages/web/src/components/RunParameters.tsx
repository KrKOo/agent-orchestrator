import { httpUrl } from "../gitHost";
import { parameterPreview, type ParameterValue, type RunParameter } from "../runParameters";
import { Collapsible, type GithubRef, MaybeLink } from "../ui";
import { LongText } from "./LongText";
import { TextBlock } from "./TextBlock";

/** `owner/name#12 — title`, linked when the stored URL is a web address; unlike `IssueLink` it wraps. */
export function RefLink({ githubRef: r }: { githubRef: GithubRef }) {
  return (
    <span className="ref-link">
      <MaybeLink href={httpUrl(r.url)}>
        {r.repo}#{r.number} — {r.title}
      </MaybeLink>
    </span>
  );
}

function Value({ label, value }: { label: string; value: ParameterValue }) {
  switch (value.kind) {
    case "unset":
      return <span className="muted">Not set</span>;
    case "ref":
      return (
        <>
          <RefLink githubRef={value.ref} />
          {value.body && (
            <Collapsible className="small" summary={<span className="muted">Description</span>}>
              <LongText text={value.body} markdown />
            </Collapsible>
          )}
        </>
      );
    case "text":
      return value.text.length > 200 || value.text.includes("\n") ? (
        <TextBlock label={label} labelled text={value.text} />
      ) : (
        <span className={value.mono ? "mono" : undefined}>{value.text}</span>
      );
  }
}

/** The parameters the run was started with: a bar under the run header with a one-line preview, opening to all values. */
export function RunParameters({ params }: { params: RunParameter[] }) {
  if (params.length === 0) return null;
  return (
    <Collapsible
      className="run-params"
      summary={
        <>
          <strong className="run-params-title">Parameters ({params.length})</strong>
          <span className="run-params-preview muted small">{parameterPreview(params)}</span>
        </>
      }
    >
      <dl className="input-rows">
        {params.map((p) => (
          <div key={p.key}>
            <dt title={p.key}>
              {p.label}
              {!p.declared && <span className="muted"> (not in the flow's inputs)</span>}
            </dt>
            <dd>
              <Value label={p.label} value={p.value} />
            </dd>
          </div>
        ))}
      </dl>
    </Collapsible>
  );
}
