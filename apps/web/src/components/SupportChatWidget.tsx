'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import {
  Bot,
  CheckCircle2,
  KeyRound,
  MessageCircle,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import {
  ApiClientError,
  apiFetch,
  getAdminSession,
  getOrderToken,
  getSavedOrders,
  type AdminSession,
  type SupportAskResult,
} from '@/lib/api';
import { markdownToPlainText } from '@/lib/markdownToPlainText';

interface ChatMessage {
  id: string;
  sender: 'user' | 'assistant' | 'error';
  text: string;
  meta?: SupportAskResult;
}

const SUGGESTIONS = [
  'Where is my food right now?',
  'Why is my delivery delayed?',
  'When will my order arrive?',
];

const DELAY_LABEL: Record<string, { label: string; badgeClass: string }> = {
  NO_DELAY: { label: 'On Schedule', badgeClass: 'bg-[#028643] text-white' },
  PAYMENT_PENDING: { label: 'Waiting for Payment', badgeClass: 'bg-[#FC8A06] text-white' },
  WAITING_FOR_RIDER: { label: 'Finding a Rider', badgeClass: 'bg-[#FC8A06] text-white' },
  KITCHEN_PREP_DELAY: { label: 'Kitchen Still Cooking', badgeClass: 'bg-amber-600 text-white' },
  TRAFFIC_OR_DISTANCE: { label: 'Heavy Traffic / Distance', badgeClass: 'bg-sky-600 text-white' },
  CANCELLED: { label: 'Order Cancelled', badgeClass: 'bg-rose-600 text-white' },
};

const STATUS_LABEL: Record<string, string> = {
  PLACED: 'Order Placed',
  ACCEPTED: 'Cooking',
  READY: 'Ready for Pickup',
  PICKED_UP: 'On the Way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

export function SupportChatWidget() {
  const pathname = usePathname();
  const trackMatch = pathname?.match(/^\/track\/([^/]+)/);
  const routeOrderId = trackMatch?.[1] ?? '';

  const [open, setOpen] = useState(false);
  const [adminSession, setAdminSession] = useState<AdminSession | null>(null);
  const [savedOrders, setSavedOrders] = useState<
    Array<{ orderId: string; token: string; roleLabel: string }>
  >([]);
  const [selectedOrderId, setSelectedOrderId] = useState<string>('');
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      sender: 'assistant',
      text: 'Hello! Ask me where your order is, when it will arrive, or why a delivery is taking longer. I check your real order status before answering.',
    },
  ]);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const syncAll = () => {
      setAdminSession(getAdminSession());
      setSavedOrders(getSavedOrders());
    };
    syncAll();

    const onOpenSupport = (ev: Event) => {
      const detail = (ev as CustomEvent<{ orderId?: string; question?: string }>).detail;
      setOpen(true);
      if (detail?.orderId) setSelectedOrderId(detail.orderId);
      if (detail?.question) setQuestion(detail.question);
    };

    window.addEventListener('tomato-auth-changed', syncAll);
    window.addEventListener('tomato-order-tokens-changed', syncAll);
    window.addEventListener('tomato-open-support', onOpenSupport);
    return () => {
      window.removeEventListener('tomato-auth-changed', syncAll);
      window.removeEventListener('tomato-order-tokens-changed', syncAll);
      window.removeEventListener('tomato-open-support', onOpenSupport);
    };
  }, []);

  useEffect(() => {
    if (routeOrderId) {
      setSelectedOrderId(routeOrderId);
    } else if (!selectedOrderId && savedOrders.length > 0) {
      setSelectedOrderId(savedOrders[0]!.orderId);
    }
  }, [routeOrderId, savedOrders, selectedOrderId]);

  useEffect(() => {
    if (open && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, open]);

  const effectiveOrderId = routeOrderId || selectedOrderId;

  const activeToken = useMemo(() => {
    if (effectiveOrderId) {
      const ordTok = getOrderToken(effectiveOrderId);
      if (ordTok?.token) return ordTok.token;
    }
    if (savedOrders[0]?.token) return savedOrders[0].token;
    if (adminSession?.token) return adminSession.token;
    return null;
  }, [effectiveOrderId, savedOrders, adminSession]);

  async function sendQuestion(rawQ: string) {
    const trimmed = rawQ.trim();
    if (!trimmed || loading) return;

    if (!activeToken) {
      setMessages((prev) => [
        ...prev,
        {
          id: `err-${Date.now()}`,
          sender: 'error',
          text: 'Please sign in or place/claim a sample order in Food Rescue or Rush Demo first so I can look up an order for you.',
        },
      ]);
      return;
    }

    setMessages((prev) => [
      ...prev,
      {
        id: `u-${Date.now()}`,
        sender: 'user',
        text: trimmed,
      },
    ]);
    setQuestion('');
    setLoading(true);

    try {
      const body: { question: string; order_id?: string } = { question: trimmed };
      if (effectiveOrderId) {
        body.order_id = effectiveOrderId;
      }

      const res = await apiFetch<SupportAskResult>('/api/support/ask', {
        method: 'POST',
        token: activeToken,
        body: JSON.stringify(body),
      });

      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          sender: 'assistant',
          text: res.answer,
          meta: res,
        },
      ]);
    } catch (err) {
      const friendlyErr =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Sorry, could not check your order right now. Please try again.';
      setMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          sender: 'error',
          text: friendlyErr,
        },
      ]);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="fixed bottom-5 right-5 z-[1100] flex flex-col items-end gap-3">
      {open && (
        <div className="flex h-[500px] w-[calc(100vw-2.5rem)] max-w-[390px] flex-col overflow-hidden rounded-[12px] border border-black/15 bg-white shadow-[0_18px_48px_rgba(3,8,31,0.28)]">
          {/* Header */}
          <div className="flex items-center justify-between bg-[#03081F] px-4 py-3.5 text-white">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-full bg-[#FC8A06] text-white shadow-sm">
                <Bot className="h-5 w-5" />
              </div>
              <div>
                <div className="flex items-center gap-1.5 text-sm font-bold tracking-tight">
                  Order Help Assistant
                  <span className="rounded-full bg-[#028643] px-2 py-0.5 text-[10px] font-semibold">
                    ONLINE
                  </span>
                </div>
                <p className="text-[11px] text-white/75">
                  Instant answers from your live order details
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close help chat"
              className="rounded-full p-1.5 text-white/75 transition hover:bg-white/10 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Order Picker Strip */}
          <div className="flex items-center justify-between gap-2 border-b border-black/10 bg-[#FAFAFA] px-3.5 py-2 text-[11px]">
            <span className="font-semibold text-[#03081F]">Checking order:</span>
            {routeOrderId ? (
              <span className="rounded-full bg-[#03081F] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                #{routeOrderId.slice(0, 8)}
              </span>
            ) : savedOrders.length > 0 ? (
              <select
                value={selectedOrderId}
                onChange={(e) => setSelectedOrderId(e.target.value)}
                className="max-w-[215px] truncate rounded-full border border-black/15 bg-white px-2.5 py-0.5 font-mono text-[10px] text-[#03081F] focus:border-[#FC8A06] focus:outline-none"
              >
                <option value="">Most recent order</option>
                {savedOrders.slice(0, 10).map((o) => (
                  <option key={o.orderId} value={o.orderId}>
                    Order #{o.orderId.slice(0, 8)}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-[11px] text-neutral-500">
                {adminSession ? 'Manager account active' : 'No active order yet'}
              </span>
            )}
          </div>

          {/* Messages */}
          <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto bg-[#FBFBFB] p-3.5">
            {messages.map((m) => {
              const delayInfo = m.meta
                ? (DELAY_LABEL[m.meta.delay_reason] ?? DELAY_LABEL.NO_DELAY)
                : null;
              return (
                <div
                  key={m.id}
                  className={`flex flex-col ${
                    m.sender === 'user' ? 'items-end' : 'items-start'
                  }`}
                >
                  <div
                    className={`max-w-[88%] rounded-[12px] px-3.5 py-2.5 text-xs leading-relaxed ${
                      m.sender === 'user'
                        ? 'bg-[#03081F] text-white shadow-sm'
                        : m.sender === 'error'
                          ? 'border border-rose-200 bg-rose-50 text-rose-700'
                          : 'border border-black/10 bg-white text-[#03081F] shadow-[2px_2px_8px_rgba(0,0,0,0.04)]'
                    }`}
                  >
                    {m.meta && delayInfo && (
                      <div className="mb-2 flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${delayInfo.badgeClass}`}
                        >
                          {delayInfo.label}
                        </span>
                        {m.meta.order_status && (
                          <span className="rounded-full bg-[#F5F5F5] px-2 py-0.5 text-[10px] font-medium text-[#03081F]">
                            {STATUS_LABEL[m.meta.order_status] ?? m.meta.order_status}
                          </span>
                        )}
                      </div>
                    )}

                    <p className="whitespace-pre-wrap">
                      {m.sender === 'assistant' ? markdownToPlainText(m.text) : m.text}
                    </p>

                    {m.meta && (
                      <div className="mt-2 flex items-center gap-1 border-t border-black/5 pt-1.5 text-[10px] font-medium text-[#028643]">
                        <CheckCircle2 className="h-3 w-3" />
                        Verified with your live order records
                      </div>
                    )}
                  </div>
                </div>
              );
            })}

            {loading && (
              <div className="flex items-start">
                <div className="rounded-[12px] border border-black/10 bg-white px-3.5 py-2 text-xs text-neutral-500">
                  Checking your order details...
                </div>
              </div>
            )}
          </div>

          {/* Suggestions + Input */}
          <div className="border-t border-black/10 bg-white p-3">
            {!activeToken && (
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event('tomato-open-login'))}
                className="mb-2 inline-flex w-full items-center justify-center gap-1.5 rounded-[120px] bg-[#FC8A06]/15 px-3 py-1.5 text-[11px] font-semibold text-[#03081F] hover:bg-[#FC8A06]/25"
              >
                <KeyRound className="h-3 w-3 text-[#FC8A06]" />
                Sign in or place a demo order first
              </button>
            )}

            <div className="mb-2 flex flex-wrap gap-1.5">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  disabled={loading}
                  onClick={() => void sendQuestion(s)}
                  className="rounded-[120px] border border-black/15 bg-[#F8F8F8] px-2.5 py-1 text-[10px] font-medium text-[#03081F] transition hover:border-[#FC8A06] hover:bg-[#FC8A06]/10 disabled:opacity-40"
                >
                  {s}
                </button>
              ))}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void sendQuestion(question);
              }}
              className="flex items-center gap-2"
            >
              <input
                type="text"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                disabled={loading}
                placeholder="Ask about your delivery..."
                className="flex-1 rounded-[120px] border border-black/15 bg-[#FAFAFA] px-3.5 py-2 text-xs text-[#03081F] placeholder:text-neutral-400 focus:border-[#FC8A06] focus:bg-white focus:outline-none"
              />
              <button
                type="submit"
                disabled={loading || !question.trim()}
                aria-label="Send message"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#FC8A06] text-white shadow-sm transition hover:bg-[#e57c04] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Send className="h-4 w-4" />
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Floating Help Button */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={open ? 'Close help chat' : 'Open help chat'}
        className="group relative flex items-center gap-2.5 rounded-[120px] bg-[#03081F] px-4 py-3 text-white shadow-[0_10px_28px_rgba(3,8,31,0.32)] ring-2 ring-[#FC8A06] transition hover:scale-[1.03] hover:bg-[#09123a]"
      >
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#FC8A06] text-white">
          {open ? <X className="h-4 w-4" /> : <MessageCircle className="h-4 w-4" />}
        </span>
        <span className="text-xs font-semibold tracking-tight">
          {open ? 'Close Help' : 'Help Chat'}
        </span>
        {!open && (
          <span className="flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-2.5 w-2.5 animate-ping rounded-full bg-[#028643] opacity-75" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#028643]" />
          </span>
        )}
        <Sparkles className="hidden h-3.5 w-3.5 text-[#FC8A06] sm:inline" />
      </button>
    </div>
  );
}
