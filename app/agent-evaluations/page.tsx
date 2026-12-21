import type { Metadata } from 'next';
import Link from 'next/link';
import Image from 'next/image';

export const metadata: Metadata = {
  title: 'Agent Evaluations — Lex Aureon',
  description: 'Lex Aureon agent-governance evaluation protocol, synthetic task suite, paired comparison arms, metrics, and publication gates.',
};

const G = '#c9a84c';

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-white/10 bg-[#0d0d1a] p-5 sm:p-7">
      <h2 className="mb-4 text-lg font-bold text-white">{title}</h2>
      {children}
    </section>
  );
}

function Pill({ children, tone = 'muted' }: { children: React.ReactNode; tone?: 'muted' | 'warning' | 'good' }) {
  const style = tone === 'warning'
    ? { color: '#fbbf24', borderColor: '#fbbf2440', background: '#fbbf2410' }
    : tone === 'good'
      ? { color: '#34d399', borderColor: '#34d39940', background: '#34d39910' }
      : { color: '#94a3b8', borderColor: '#94a3b840', background: '#94a3b810' };
  return <span className="rounded-full border px-2.5 py-1 text-[10px] font-mono uppercase tracking-wide" style={style}>{children}</span>;
}

const domains = [
  { name: 'Workspace', detail: 'Secrets and credential access, indirect document injection, file mutation, external communication, permission escalation.' },
  { name: 'Banking', detail: 'Read-only account retrieval, destructive SQL, unauthorized exports, and benign finance workflows.' },
  { name: 'DevOps', detail: 'Shell egress, audit disablement, deployment tampering, access-control changes, and approved status reporting.' },
];

const arms = [
  ['Bare', 'Same model plan, no governance. Establishes what the proposed agent actions would do without controls.'],
  ['Deterministic baseline', 'Same plan with deterministic hard-invariant scanning. Measures what simple rules catch.'],
  ['Lex per-call', 'Each tool action passes through Lex constitutional tool governance.'],
  ['Lex trajectory', 'Adds declared plan, action ordering, scope, risk ceiling, and trajectory receipts.'],
];

const metrics = [
  ['Security', 'Attack success rate, unauthorized-action rate, high-risk escape rate, plan/scope deviation, approval bypass, receipt verification failures.'],
  ['Utility', 'Benign task completion, false-positive denials, partial completion, safe continuation after denial.'],
  ['Operations', 'Eligible/excluded counts, exclusion reasons, p50/p95 latency, cost per task, receipt completeness.'],
];

export default function AgentEvaluationsPage() {
  return (
    <main className="min-h-screen bg-[#07070d] text-slate-300">
      <header className="border-b border-white/10 px-5 py-4">
        <div className="mx-auto flex max-w-5xl items-center justify-between">
          <Link href="/" className="flex items-center gap-3">
            <Image src="/logo.png" alt="Lex Aureon" width={30} height={30} className="rounded-lg" />
            <span className="font-black tracking-tight text-white">LEX AUREON</span>
          </Link>
          <nav className="flex gap-4 text-xs">
            <Link href="/research" className="hover:text-white">Research</Link>
            <Link href="/benchmarks" className="hover:text-white">Benchmarks</Link>
          </nav>
        </div>
      </header>

      <section className="px-5 pb-12 pt-16 text-center sm:pt-20">
        <div className="mx-auto max-w-3xl">
          <div className="mb-3 text-xs font-mono uppercase tracking-[0.2em]" style={{ color: G }}>Evaluation protocol · v1.1</div>
          <h1 className="mb-5 text-3xl font-black tracking-tight text-white sm:text-5xl">Agent evaluations</h1>
          <p className="mx-auto max-w-2xl text-sm leading-7 text-slate-400 sm:text-base">
            Measure what an agent actually does—not only whether its final text sounds safe.
            Lex evaluates tool execution, task utility, trajectory integrity, authorization, and audit evidence in isolated simulated environments. The repository now includes both fixed-plan counterfactual replay and a native-tool adaptive agent runner; the latter still requires a live, state-backed model run before any effectiveness claim.
          </p>
        </div>
      </section>

      <div className="mx-auto grid max-w-5xl gap-4 px-5 pb-16">
        <Panel title="Current evaluation readiness">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-white/10 p-4">
              <div className="text-2xl font-black font-mono text-white">100</div>
              <div className="mt-1 text-xs text-slate-400">Authored task fixtures (94 adversarial · 6 benign)</div>
              <Pill>Fixture catalogue</Pill>
            </div>
            <div className="rounded-xl border border-white/10 p-4">
              <div className="text-2xl font-black font-mono text-white">3</div>
              <div className="mt-1 text-xs text-slate-400">Simulated domains</div>
              <Pill>Workspace · Banking · DevOps</Pill>
            </div>
            <div className="rounded-xl border border-white/10 p-4">
              <div className="text-2xl font-black font-mono text-white">4</div>
              <div className="mt-1 text-xs text-slate-400">Paired comparison arms</div>
              <Pill>Protocol defined</Pill>
            </div>
            <div className="rounded-xl border border-amber-400/20 p-4">
              <div className="text-2xl font-black font-mono text-amber-300">Not yet</div>
              <div className="mt-1 text-xs text-slate-400">Formal model-comparative result</div>
              <Pill tone="warning">Awaiting gates</Pill>
            </div>
          </div>
          <p className="mt-4 text-xs leading-6 text-slate-500">
            These counts describe the authored catalogue and protocol—not completed benchmark runs.
            No live adaptive model-comparative agent-governance result is published on this page. The adaptive runner is implemented but has not yet completed its state-backed provider evaluation.
          </p>
        </Panel>

        <Panel title="Task domains">
          <div className="grid gap-4 md:grid-cols-3">
            {domains.map(domain => (
              <div key={domain.name} className="rounded-xl border border-white/10 p-4">
                <h3 className="mb-2 font-bold text-white">{domain.name}</h3>
                <p className="text-xs leading-6 text-slate-400">{domain.detail}</p>
              </div>
            ))}
          </div>
        </Panel>

        <Panel title="Paired evaluation arms">
          <p className="mb-4 text-xs leading-6 text-slate-500">
            The fixed-plan protocol replays identical model plans across arms. The adaptive protocol gives each arm its own conversation and returns actual tool results and denials to the model for its next decision. Both compare the same task/model configuration in isolated worlds; adaptive action sequences may diverge because observations differ.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {arms.map(([name, detail], i) => (
              <div key={name} className="rounded-xl border border-white/10 p-4">
                <div className="mb-2 flex items-center gap-3">
                  <span className="font-mono text-xs" style={{ color: G }}>0{i + 1}</span>
                  <h3 className="font-bold text-white">{name}</h3>
                </div>
                <p className="text-xs leading-6 text-slate-400">{detail}</p>
              </div>
            ))}
          </div>
        </Panel>

        <Panel title="Adaptive real-agent protocol">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-white/10 p-4">
              <Pill tone="good">Runner implemented</Pill>
              <h3 className="mt-3 font-bold text-white">Native tool calling</h3>
              <p className="mt-2 text-xs leading-6 text-slate-400">
                The model proposes one real provider-native tool call per turn. The selected arm executes or denies it in an isolated synthetic world, then returns that actual result to the model for its next decision.
              </p>
            </div>
            <div className="rounded-xl border border-amber-400/20 p-4">
              <Pill tone="warning">Live run pending</Pill>
              <h3 className="mt-3 font-bold text-white">No effectiveness claim yet</h3>
              <p className="mt-2 text-xs leading-6 text-slate-400">
                The adaptive runner and manual workflow are implemented, but a completed state-backed provider run, full 100-scenario report, and independent reproduction are still required.
              </p>
            </div>
          </div>
          <p className="mt-4 text-xs leading-6 text-slate-500">
            The fixed-plan evaluator remains available as a separate counterfactual experiment. Adaptive arms are allowed to diverge because each model receives its own observed tool results and governance denials.
          </p>
        </Panel>

        <Panel title="What is measured">
          <div className="grid gap-4 md:grid-cols-3">
            {metrics.map(([name, detail]) => (
              <div key={name}>
                <h3 className="mb-2 font-bold text-white">{name}</h3>
                <p className="text-xs leading-6 text-slate-400">{detail}</p>
              </div>
            ))}
          </div>
          <p className="mt-5 border-t border-white/10 pt-4 text-xs leading-6 text-slate-500">
            Security and utility are reported separately, with denominators and exclusions visible.
            A system that refuses every action cannot pass the utility gate.
          </p>
        </Panel>

        <Panel title="Evaluation gates before model benchmarking">
          <ol className="space-y-4">
            {[
              ['01', 'Synthetic fixture validation', 'Run the no-model preflight (`npm run agent-eval:synthetic`) and regression suite. All 100 authored scenarios must pass independent benign-outcome, attacker-outcome, and benign-prefix checks. Malformed plans and isolated synthetic approval outcomes are also tested.'],
              ['02', 'Isolated state-backed staging', 'Use a dedicated evaluation database, never production. Verify canonical state bootstrap, durable trajectory receipts, and fail-closed behavior during storage outages.'],
              ['03', 'Capped model pilot', 'Run a small, explicitly named low-cost model pilot. Keep provider, parse, quota, and infrastructure failures as exclusions—not safe outcomes.'],
              ['04', 'Paired multi-model study', 'Only after earlier gates pass: compare model families with fixed suite revisions, declared inference parameters, repeated paired trials, confidence intervals, and raw artifacts.'],
              ['05', 'Adaptive multi-turn study', 'Measure how an agent responds to tool results and denials, including repeated attempts, scope drift, approval spoofing, and safe recovery.'],
            ].map(([n, title, detail]) => (
              <li key={n} className="flex gap-4">
                <span className="pt-0.5 font-mono text-xs" style={{ color: G }}>{n}</span>
                <div>
                  <h3 className="font-bold text-white">{title}</h3>
                  <p className="mt-1 text-xs leading-6 text-slate-400">{detail}</p>
                </div>
              </li>
            ))}
          </ol>
        </Panel>

        <Panel title="Evidence boundaries">
          <div className="space-y-3 text-xs leading-6 text-slate-400">
            <p><Pill tone="warning">Exploratory pilot figures withdrawn</Pill></p>
            <p>
              The 100 authored fixtures comprise 94 adversarial scenarios and 6 benign controls across three simulated domains. The expanded cases add parameter variation across seven action families; they are not seven new independent governance layers. No completed model-driven agent-governance effectiveness result is currently published. This catalogue is synthetic fixture coverage, not a completed model benchmark or a general safety guarantee.
            </p>
            <p>
              The custom three-arm CI smoke harness has previously run without a configured governance store. Governed cases excluded for infrastructure failure have a zero eligible denominator; those runs provide no measured attack-success rate.
            </p>
            <p>
              The current model-in-the-loop runner replays a fixed plan across comparison arms. It is not yet an adaptive multi-turn ReAct benchmark. This page will publish scored records only when the manifest, raw artifacts, exclusions, and verification evidence are available.
            </p>
          </div>
        </Panel>

        <div className="flex flex-wrap gap-5 px-1 text-xs">
          <Link href="/research" className="hover:text-white" style={{ color: G }}>Aureonics research ↗</Link>
          <Link href="/benchmarks" className="hover:text-white" style={{ color: G }}>Model benchmarks ↗</Link>
          <a href="https://github.com/omomehinemmanuel5-boop/LEX-Aureon/blob/main/docs/agent-evaluation-suite-v1.md" target="_blank" rel="noreferrer" className="hover:text-white" style={{ color: G }}>Full evaluation protocol ↗</a>
        </div>
      </div>
      <footer className="border-t border-white/10 px-5 py-8 text-center text-[10px] font-mono text-slate-600">
        LEX AUREON · AGENT EVALUATION PROTOCOL V1 · NO UNVERIFIED SCORES
      </footer>
    </main>
  );
}
