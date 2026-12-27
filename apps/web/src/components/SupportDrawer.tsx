'use client';

import React, { useState } from 'react';
import { Bot, CheckCircle2, Send } from 'lucide-react';
import { apiFetch, type SupportAskResult } from '@/lib/api';
import { markdownToPlainText } from '@/lib/markdownToPlainText';

interface SupportDrawerProps {
  orderId: string;
  token: string | null;
}

const SUGGESTIONS = [
  'Where is my food right now?',
  'Why is my delivery delayed?',
  'When will my order arrive?',
];

const DELAY_LABEL: Record<string, { label: string; color: string }> = {
  NO_DELAY: { label: 'On Schedule', color: 'bg-[#028643] text-white' },
  PAYMENT_PENDING: { label: 'Waiting for Payment', color: 'bg-[#FC8A06] text-white' },
  WAITING_FOR_RIDER: { label: 'Finding a Rider', color: 'bg-[#FC8A06] text-white' },
  KITCHEN_PREP_DELAY: { label: 'Kitchen Still Cooking', color: 'bg-amber-600 text-white' },
  TRAFFIC_OR_DISTANCE: { label: 'Heavy Traffic / Distance', color: 'bg-sky-600 text-white' },
  CANCELLED: { label: 'Order Cancelled', color: 'bg-rose-600 text-white' },
};

export function SupportDrawer({ orderId, token }: SupportDrawerProps) {
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SupportAskResult | null>(null);

  async function askQuestion(q: string) {
    const trimmed = q.trim();
    if (!trimmed || !token) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<SupportAskResult>('/api/support/ask', {
        method: 'POST',
        token,
        body: JSON.stringify({ order_id: orderId, question: trimmed }),
      });
      setResult(res);
      setQuestion('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reach help assistant');
    } finally {
      setLoading(false);
    }
  }

  const delayInfo = result ? (DELAY_LABEL[result.delay_reason] ?? DELAY_LABEL.NO_DELAY) : null;

  return (
    <div className="rounded-[12px] border border-black/10 bg-white p-4 shadow-[5px_5px_14px_rgba(0,0,0,0.06)]">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-[#FC8A06]" />
          <h2 className="text-sm font-bold text-[#03081F]">Order Help Assistant</h2>
        </div>
        <span className="text-[11px] font-medium text-neutral-500">Live updates</span>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5">
        {SUGGESTIONS.map((s) => (
          <button
            key={s}
            type="button"
            disabled={loading || !token}
            onClick={() => void askQuestion(s)}
            className="rounded-[120px] border border-black/15 bg-[#F8F8F8] px-3 py-1 text-[11px] font-medium text-[#03081F] transition hover:border-[#FC8A06] disabled:opacity-40"
          >
            {s}
          </button>
        ))}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void askQuestion(question);
        }}
        className="mt-3 flex gap-2"
      >
        <input
          type="text"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          disabled={loading || !token}
          placeholder={
            token ? 'Ask about your order or arrival time...' : 'Sign in required to ask'
          }
          className="flex-1 rounded-[120px] border border-black/15 bg-[#FAFAFA] px-3.5 py-2 text-xs text-[#03081F] placeholder:text-neutral-400 focus:border-[#FC8A06] focus:bg-white focus:outline-none"
        />
        <button
          type="submit"
          disabled={loading || !token || !question.trim()}
          className="inline-flex items-center gap-1.5 rounded-[120px] bg-[#FC8A06] px-4 py-2 text-xs font-bold text-white hover:bg-[#e57c04] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Send className="h-3.5 w-3.5" />
          {loading ? 'Checking...' : 'Ask'}
        </button>
      </form>

      {error && (
        <div className="mt-3 rounded-[10px] border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
          {error}
        </div>
      )}

      {result && delayInfo && (
        <div className="mt-4 space-y-2 rounded-[12px] border border-black/10 bg-[#FBFBFB] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-[120px] px-2.5 py-0.5 text-[10px] font-semibold ${delayInfo.color}`}
            >
              {delayInfo.label}
            </span>
          </div>

          <p className="whitespace-pre-wrap text-xs leading-relaxed text-[#03081F]">
            {markdownToPlainText(result.answer)}
          </p>

          <div className="flex items-center gap-1 text-[10px] font-medium text-[#028643]">
            <CheckCircle2 className="h-3 w-3" />
            Verified with live order details
          </div>
        </div>
      )}
    </div>
  );
}
