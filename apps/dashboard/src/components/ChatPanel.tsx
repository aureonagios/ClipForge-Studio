import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import type { AgentStep, AgentTask, ChatMessage } from '../types.ts';
import { IconSend, IconSpark } from './Icons.tsx';

/**
 * The chat.
 *
 * The agent behind this can see the studio and act on it — it reads the
 * sources and the clips, starts renders, puts clips on the publish queue, and
 * can hand a piece of work to a sub-agent.
 */
export function ChatPanel({ onChanged }: { onChanged: () => void }) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<AgentStep[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskPrompt, setTaskPrompt] = useState('');
  const [taskEvery, setTaskEvery] = useState('');

  async function loadTasks() {
    try {
      const res = await api.agentTasks();
      setTasks(res.items);
    } catch {
      /* the panel is not the important part */
    }
  }

  useEffect(() => {
    void loadTasks();
    const t = setInterval(() => void loadTasks(), 5000);
    return () => clearInterval(t);
  }, []);

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    const history = [...messages, { role: 'user' as const, content: text }];
    setMessages(history);
    setInput('');
    setBusy(true);
    setError(null);
    try {
      const answer = await api.chat(history);
      setMessages([...history, { role: 'assistant', content: answer.reply || '(no answer)' }]);
      setSteps(answer.steps ?? []);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function addTask() {
    if (!taskPrompt.trim()) return;
    try {
      await api.createAgentTask({
        title: taskTitle.trim() || undefined,
        prompt: taskPrompt.trim(),
        schedule: taskEvery ? Number(taskEvery) * 60 : undefined,
      });
      setTaskTitle('');
      setTaskPrompt('');
      setTaskEvery('');
      await loadTasks();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function runNow(id: string) {
    try {
      await api.runAgentTask(id);
      await loadTasks();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="grid-2">
      <div>
        <div className="panel">
          <div className="panel-head">
            <h2>Talk to the studio</h2>
            <span className="panel-note">It can act, not just answer</span>
          </div>
          <div className="panel-body">
            <div className="chat-log">
              {messages.length === 0 ? (
                <p className="muted">
                  Ask for what you want — “cut my podcast into three shorts”, “queue the best
                  clip for Instagram”, “what failed to publish?”
                </p>
              ) : null}
              {messages.map((m, i) => (
                <div key={i} className={'chat-msg ' + m.role}>
                  <span className="chat-role">{m.role === 'user' ? 'You' : 'Studio'}</span>
                  <p>{m.content}</p>
                </div>
              ))}
              {busy ? (
                <div className="chat-msg assistant">
                  <span className="chat-role">Studio</span>
                  <p className="muted">Working…</p>
                </div>
              ) : null}
            </div>

            {steps.length ? (
              <div className="chat-steps">
                <span className="chat-role">What it did</span>
                {steps.map((s, i) => (
                  <div key={i} className="chat-step">
                    <code>{s.tool}</code>
                    <span className="muted">{summarise(s.result)}</span>
                  </div>
                ))}
              </div>
            ) : null}

            {error ? (
              <div className="banner">
                <p>{error}</p>
              </div>
            ) : null}

            <div className="field">
              <label htmlFor="chat-input">Message</label>
              <textarea
                id="chat-input"
                rows={3}
                value={input}
                placeholder="What should the studio do?"
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send();
                }}
              />
            </div>
            <button className="btn btn-primary btn-block" onClick={() => void send()} disabled={busy || !input.trim()}>
              <IconSend size={15} /> {busy ? 'Thinking…' : 'Send'}
            </button>
          </div>
        </div>
      </div>

      <div>
        <div className="panel">
          <div className="panel-head">
            <h2>Autonomous tasks</h2>
            <span className="panel-note">It works on its own</span>
          </div>
          <div className="panel-body">
            <p className="muted">
              Give it a job and it does it — once, or again every so often. The studio picks the
              task up by itself.
            </p>
            <div className="field">
              <label htmlFor="task-title">Title</label>
              <input
                id="task-title"
                value={taskTitle}
                placeholder="Morning clip round-up"
                onChange={(e) => setTaskTitle(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="task-prompt">What should it do?</label>
              <textarea
                id="task-prompt"
                rows={3}
                value={taskPrompt}
                placeholder="Find the best clip of the day and queue it for Instagram"
                onChange={(e) => setTaskPrompt(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="task-every">Repeat every (minutes, empty = once)</label>
              <input
                id="task-every"
                type="number"
                min={1}
                value={taskEvery}
                placeholder="60"
                onChange={(e) => setTaskEvery(e.target.value)}
              />
            </div>
            <button className="btn btn-primary btn-block" onClick={() => void addTask()} disabled={!taskPrompt.trim()}>
              <IconSpark size={15} /> Add the task
            </button>

            <div className="tasks">
              {tasks.length === 0 ? (
                <p className="muted">No tasks yet.</p>
              ) : null}
              {tasks.map((t) => (
                <div key={t.id} className="task">
                  <div className="row-between">
                    <strong>{t.title || t.prompt.slice(0, 48)}</strong>
                    <span className={'chip ' + t.status}>{t.status}</span>
                  </div>
                  <div className="muted tiny">{t.prompt.slice(0, 160)}</div>
                  {t.result ? <div className="task-result">{t.result.slice(0, 300)}</div> : null}
                  {t.error ? <div className="job-err">{t.error.slice(0, 200)}</div> : null}
                  <div className="row-between">
                    <span className="muted tiny">
                      {t.schedule ? 'every ' + Math.round(Number(t.schedule) / 60) + ' min' : 'once'} ·
                      attempts {t.attempts}
                    </span>
                    <button className="btn btn-sm" onClick={() => void runNow(t.id)}>
                      Run now
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** A one-line summary of what a tool returned. */
function summarise(result: string): string {
  try {
    const parsed = JSON.parse(result) as unknown;
    if (Array.isArray(parsed)) return parsed.length + ' rows';
    if (parsed && typeof parsed === 'object') {
      const keys = Object.keys(parsed as Record<string, unknown>);
      return keys.slice(0, 4).join(', ');
    }
  } catch {
    /* not JSON */
  }
  return result.slice(0, 80);
}
