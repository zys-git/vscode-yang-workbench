/**
 * Single-file Webview Worker (loaded via blob: URL).
 * Owns the editable DataTree; communicates only with plain serializable objects.
 */
import { YangEngine, toValidationIssues, type TreeEdit } from '@yang-workbench/core/worker';
import type { ChangeItem, SchemaBundle, TextFormat, UiNode, ValidationIssue, WorkerRequest, WorkerResponse } from '@yang-workbench/core/protocol';

interface WorkerState {
  format: TextFormat;
  tree?: ReturnType<YangEngine['decode']>;
  baseline?: ReturnType<YangEngine['decode']>;
  lastSnapshot?: UiNode[];
  lastChanges: ChangeItem[];
}

const engine = new YangEngine();
const state: WorkerState = {
  format: 'xml',
  lastChanges: []
};

function post(requestId: string, ok: boolean, data?: unknown, error?: { code: string; message: string; issues?: ValidationIssue[] }): void {
  const res: WorkerResponse = { requestId, ok, data, error };
  self.postMessage(res);
}

function snapshot(withPositions = false): UiNode[] {
  if (!state.tree) return [];
  const snap = engine.snapshot(state.tree, withPositions);
  state.lastSnapshot = snap;
  return snap;
}

function changes(): ChangeItem[] {
  if (!state.tree || !state.baseline) return [];
  state.lastChanges = engine.diff(state.baseline, state.tree);
  return state.lastChanges;
}

function currentText(): string {
  return state.tree ? engine.encode(state.tree, state.format) : '';
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { requestId, type, payload } = event.data;
  try {
    switch (type) {
      case 'loadSchema': {
        const bundle = payload as SchemaBundle;
        await engine.loadSchema(bundle);
        state.format = bundle.format;
        post(requestId, true, { ready: true, revision: bundle.revision, diagnostics: [...(bundle.diagnostics ?? []), ...engine.getSchemaDiagnostics()] });
        return;
      }
      case 'decode': {
        const { text, format, positions, setAsBaseline } = payload as {
          text: string; format: TextFormat; positions?: boolean; setAsBaseline?: boolean;
        };
        state.format = format;
        try {
          const { tree, issues } = engine.decodeWithIssues(text, format, positions ?? false);
          state.tree = tree;
          if (setAsBaseline || !state.baseline) state.baseline = tree;
          let noModelMatch = false;
          try { noModelMatch = !engine.hasRootElement(text, format); } catch { /* malformed XML */ }
          post(requestId, true, {
            keepPrevious: noModelMatch,
            noModelMatch,
            snapshot: snapshot(positions ?? false),
            issues,
            changes: changes(),
            baselineText: engine.encode(state.baseline!, format),
            text: null
          });
        } catch (err) {
          // Keep the last valid tree; never crash the Visual Tree on malformed text.
          let noModelMatch = false;
          try { noModelMatch = !engine.hasRootElement(text, format); } catch { /* malformed XML */ }
          post(requestId, true, {
            keepPrevious: true,
            noModelMatch,
            snapshot: state.lastSnapshot ?? [],
            issues: engine.decodeIssues(err),
            changes: state.lastChanges,
            text: null
          });
        }
        return;
      }
      case 'edit': {
        if (!state.tree) throw new Error('NO_TREE');
        const editedPath = engine.applyEdit(state.tree, payload as TreeEdit);
        const editIssues = [...engine.lastEditIssues];
        const text = currentText();
        // Re-decode mainly to refresh source positions for the text↔tree link. A strict
        // decode can fail on other pending placeholders; that must never discard a
        // successful edit (list keys / leaves) by rolling back to the previous snapshot.
        let tree = state.tree;
        try {
          tree = engine.decode(text, state.format, true);
        } catch {
          // Keep the in-memory tree produced by applyEdit; line numbers become best-effort.
        }
        state.tree = tree;
        post(requestId, true, {
          editedPath,
          snapshot: snapshot(true),
          text,
          changes: changes(),
          issues: [...editIssues, ...engine.validate(tree, { partial: true, semantics: 'warning' })]
        });
        return;
      }
      case 'validate': {
        if (!state.tree) throw new Error('NO_TREE');
        const { partial } = (payload ?? {}) as { partial?: boolean };
        post(requestId, true, { issues: engine.validate(state.tree, { partial: partial ?? false }) });
        return;
      }
      case 'children': {
        const { path } = payload as { path: string };
        post(requestId, true, { children: engine.children(path, { config: true }) });
        return;
      }
      case 'modelList': {
        post(requestId, true, { modules: engine.modelList() });
        return;
      }
      case 'modelRoots': {
        const { module, revision } = payload as { module: string; revision?: string };
        post(requestId, true, { nodes: engine.modelRoots(module, revision) });
        return;
      }
      case 'modelChildren': {
        const { path } = payload as { path: string };
        post(requestId, true, { nodes: engine.modelChildren(path) });
        return;
      }
      case 'modelPath': {
        const { path } = payload as { path: string };
        post(requestId, true, { nodes: engine.modelPath(path) });
        return;
      }
      case 'queryXml': {
        const { path } = payload as { path: string };
        post(requestId, true, engine.queryFor(path));
        return;
      }
      case 'describe': {
        const { path } = payload as { path: string };
        post(requestId, true, { node: engine.describe(path) });
        return;
      }
      case 'diff': {
        post(requestId, true, { changes: changes() });
        return;
      }
      case 'setBaseline': {
        if (state.tree) state.baseline = state.tree;
        post(requestId, true, { changes: [] });
        return;
      }
      case 'buildCommitText': {
        if (!state.tree || !state.baseline) throw new Error('NO_TREE');
        const { selectedIndexes, format } = payload as { selectedIndexes: number[]; format: TextFormat };
        post(requestId, true, {
          text: engine.buildCommitText(state.baseline, state.tree, selectedIndexes, format ?? state.format)
        });
        return;
      }
      case 'decodeState': {
        const { text } = payload as { text: string };
        const { tree, issues } = engine.decodeWithIssues(text, 'xml', false);
        post(requestId, true, { snapshot: engine.snapshot(tree, false), issues });
        return;
      }
      case 'renderResponse': {
        const { text, format } = payload as { text: string; format: TextFormat };
        const { tree, issues } = engine.decodeWithIssues(text, format, false);
        post(requestId, true, { snapshot: engine.snapshot(tree, false), issues });
        return;
      }
      default:
        throw new Error(`UNKNOWN_WORKER_MESSAGE: ${type}`);
    }
  } catch (err) {
    post(requestId, false, undefined, {
      code: 'WORKER_ERROR',
      message: err instanceof Error ? err.message : String(err),
      issues: 'issues' in (err as object) ? toValidationIssues((err as { issues: Parameters<typeof toValidationIssues>[0] }).issues) : undefined
    });
  }
};
