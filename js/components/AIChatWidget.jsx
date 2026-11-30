import React, { useState, useEffect, useRef } from 'react';
import { Icon } from './Icons.jsx';
import { CONTACT_CHANNELS } from '../store.js';
import { useTranslation } from '../i18n.jsx';

export function AIChatWidget({ onNavigate, onOpenContactModal, currentView }) {
  const { language } = useTranslation();
  const isTh = language === 'th';

  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState([]);
  const [inputMessage, setInputMessage] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [hasUnread, setHasUnread] = useState(false);
  const [showTooltip, setShowTooltip] = useState(true);

  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);

  // Initialize or reset welcome message based on language
  const getInitialMessages = (lang) => {
    const isThai = lang === 'th';
    return [
      {
        id: 'welcome',
        role: 'model',
        text: isThai
          ? `สวัสดีครับ! ยินดีต้อนรับสู่ **NoName Laundry** 🧺\n\nผมเป็น AI ผู้ช่วยบริการลูกค้า 24 ชม. คุณสามารถถามข้อมูลราคา ขั้นตอนการรับ-ส่งผ้าที่คอนโด ตรวจสอบพื้นที่บริการ หรือเช็คสถานะออเดอร์ได้ทันทีครับ!`
          : `Hello! Welcome to **NoName Laundry** 🧺\n\nI am your 24/7 AI Customer Assistant. Ask me anything about our by-the-KG pricing, condo lobby pickup process, Bangkok & Pattaya coverage, or track your order status in real time!`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      }
    ];
  };

  useEffect(() => {
    // Set initial welcome message
    setMessages(getInitialMessages(language));
  }, [language]);

  // Auto-scroll to bottom of messages
  useEffect(() => {
    if (isOpen) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, isOpen, isLoading]);

  // Focus input when opened
  useEffect(() => {
    if (isOpen) {
      setTimeout(() => inputRef.current?.focus(), 150);
      setHasUnread(false);
      setShowTooltip(false);
    }
  }, [isOpen]);

  // Global event listener to open AI chat from any button or modal
  useEffect(() => {
    const handleOpenAi = () => {
      setIsOpen(true);
      setShowTooltip(false);
    };
    window.addEventListener('open-ai-chat', handleOpenAi);
    return () => window.removeEventListener('open-ai-chat', handleOpenAi);
  }, []);

  const handleSendMessage = async (textToSend) => {
    const text = (textToSend || inputMessage).trim();
    if (!text || isLoading) return;

    const userMsgId = 'user-' + Date.now();
    const newUserMsg = {
      id: userMsgId,
      role: 'user',
      text: text,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };

    const newHistory = [...messages, newUserMsg];
    setMessages(newHistory);
    setInputMessage('');
    setIsLoading(true);

    try {
      // Prepare history payload for API (role: user/model)
      const apiHistory = newHistory.slice(-8).map(m => ({
        role: m.role === 'user' ? 'user' : 'model',
        text: m.text
      }));

      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          history: apiHistory,
          language: language
        })
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const data = await res.json();
      const botReply = data.reply || (isTh ? 'ขออภัยครับ กรุณาลองใหม่อีกครั้ง หรือติดต่อทาง WhatsApp +66 80 888 9885 ครับ' : 'Sorry, please try again or contact us via WhatsApp at +66 80 888 9885.');

      const botMsg = {
        id: 'bot-' + Date.now(),
        role: 'model',
        text: botReply,
        orderFound: data.orderFound,
        orderId: data.orderId,
        provider: data.provider,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      };

      setMessages(prev => [...prev, botMsg]);
      if (!isOpen) setHasUnread(true);
    } catch (err) {
      console.warn('[AIChatWidget] Error sending message:', err.message);
      const errorMsg = {
        id: 'err-' + Date.now(),
        role: 'model',
        text: isTh
          ? `ขออภัยครับ ระบบกำลังเชื่อมต่อ กรุณาติดต่อทีมงานได้โดยตรงทาง WhatsApp **+66 80 888 9885** หรือ LINE **@nonamelaundry** ครับ`
          : `I am currently experiencing a connection hiccup. Please reach our live customer team via WhatsApp at **+66 80 888 9885** or LINE at **@nonamelaundry**.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      };
      setMessages(prev => [...prev, errorMsg]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  const handleResetChat = () => {
    setMessages(getInitialMessages(language));
    setTimeout(() => inputRef.current?.focus(), 100);
  };

  // Quick suggestion chips
  const quickChips = isTh ? [
    { label: '💰 ราคาและบริการ', query: 'ราคาค่าบริการซักอบพับและซักรีดคิดยังไง?' },
    { label: '🏢 ส่งผ้าที่คอนโดยังไง?', query: 'ขั้นตอนการรับส่งผ้าที่นิติบุคคลคอนโดทำอย่างไร?' },
    { label: '📦 เช็คสถานะออเดอร์', query: 'ต้องการเช็คสถานะออเดอร์ซักผ้า' },
    { label: '📍 พื้นที่ให้บริการ', query: 'ให้บริการพื้นที่ไหนบ้างในกรุงเทพฯ และพัทยา?' },
    { label: '📞 ติดต่อเจ้าหน้าที่', query: 'ขอช่องทางติดต่อเจ้าหน้าที่และเบอร์โทร' }
  ] : [
    { label: '💰 Pricing & Rates', query: 'What are your prices for wash & fold and ironing?' },
    { label: '🏢 Condo Lobby Pickup', query: 'How does condominium juristic lobby pickup work?' },
    { label: '📦 Track Order Status', query: 'I would like to track my laundry order' },
    { label: '📍 Service Coverage', query: 'Which areas do you cover in Bangkok and Pattaya?' },
    { label: '📞 Talk to Human Agent', query: 'I need to speak with a human customer support agent' }
  ];

  // Helper to render markdown-like formatted text (bold, lists, links)
  const renderFormattedText = (text) => {
    if (!text) return null;

    // Split paragraphs
    const paragraphs = text.split('\n\n');

    return paragraphs.map((para, pIdx) => {
      const lines = para.split('\n');

      return (
        <div key={pIdx} className="space-y-1 mb-2 last:mb-0">
          {lines.map((line, lIdx) => {
            const trimmed = line.trim();

            // Bullet points
            const isBullet = trimmed.startsWith('- ') || trimmed.startsWith('* ') || trimmed.startsWith('• ');
            const cleanLine = isBullet ? trimmed.replace(/^[-*•]\s+/, '') : line;

            return (
              <div key={lIdx} className={isBullet ? 'flex items-start gap-1.5 pl-1' : ''}>
                {isBullet && <span className="text-sky-500 font-bold shrink-0">•</span>}
                <div className="leading-relaxed break-words">
                  {parseLineFormatting(cleanLine)}
                </div>
              </div>
            );
          })}
        </div>
      );
    });
  };

  // Format inline bold and links
  const parseLineFormatting = (line) => {
    // Match markdown links [text](url) and bold **bold**
    const parts = [];
    let remaining = line;
    let keyIdx = 0;

    // Regex to capture markdown links [title](href)
    const linkRegex = /\[([^\]]+)\]\(([^)]+)\)/;
    // Regex for bold **text**
    const boldRegex = /\*\*([^*]+)\*\*/;

    while (remaining.length > 0) {
      const linkMatch = remaining.match(linkRegex);
      const boldMatch = remaining.match(boldRegex);

      // Find which comes first
      const linkIdx = linkMatch ? linkMatch.index : -1;
      const boldIdx = boldMatch ? boldMatch.index : -1;

      if (linkIdx === -1 && boldIdx === -1) {
        parts.push(<span key={keyIdx++}>{remaining}</span>);
        break;
      }

      if (linkIdx !== -1 && (boldIdx === -1 || linkIdx < boldIdx)) {
        // Link matched first
        if (linkIdx > 0) {
          parts.push(parseBoldOnly(remaining.slice(0, linkIdx), keyIdx++));
        }
        const linkText = linkMatch[1];
        const linkUrl = linkMatch[2];

        // If internal jump link
        if (linkUrl.startsWith('#')) {
          const targetView = linkUrl.replace('#', '');
          parts.push(
            <button
              key={keyIdx++}
              onClick={() => {
                if (onNavigate) onNavigate(targetView);
                setIsOpen(false);
              }}
              className="inline-flex items-center gap-1 font-bold text-sky-600 hover:text-sky-700 underline mx-0.5 cursor-pointer"
            >
              {linkText}
            </button>
          );
        } else {
          parts.push(
            <a
              key={keyIdx++}
              href={linkUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-0.5 font-bold text-sky-600 hover:text-sky-700 underline mx-0.5"
            >
              {linkText}
              <Icon name="externalLink" className="w-3 h-3 inline" />
            </a>
          );
        }
        remaining = remaining.slice(linkIdx + linkMatch[0].length);
      } else {
        // Bold matched first
        if (boldIdx > 0) {
          parts.push(<span key={keyIdx++}>{remaining.slice(0, boldIdx)}</span>);
        }
        parts.push(
          <strong key={keyIdx++} className="font-bold text-slate-900">
            {boldMatch[1]}
          </strong>
        );
        remaining = remaining.slice(boldIdx + boldMatch[0].length);
      }
    }

    return parts;
  };

  const parseBoldOnly = (text, startKey) => {
    const parts = [];
    const boldParts = text.split(/\*\*([^*]+)\*\*/);
    boldParts.forEach((part, i) => {
      if (i % 2 === 1) {
        parts.push(<strong key={`${startKey}-${i}`} className="font-bold text-slate-900">{part}</strong>);
      } else if (part) {
        parts.push(<span key={`${startKey}-${i}`}>{part}</span>);
      }
    });
    return parts;
  };

  return (
    <>
      {/* Floating Trigger Button */}
      <div className={`fixed right-4 sm:right-6 z-40 flex flex-col items-end gap-2 transition-all ${
        (currentView === 'home' || currentView === 'services')
          ? 'bottom-20 lg:bottom-6'
          : 'bottom-6'
      }`}>
        {/* Subtle Teaser Tooltip when closed */}
        {!isOpen && showTooltip && (
          <div className="bg-slate-900 text-white text-xs px-3.5 py-2 rounded-2xl shadow-xl border border-slate-700 flex items-center gap-2 animate-bounce">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping-subtle" />
            <span className="font-medium">
              {isTh ? '💬 มีคำถาม? แชทกับ AI ได้ 24 ชม.' : '💬 Have a question? Ask our AI 24/7'}
            </span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                setShowTooltip(false);
              }}
              className="text-slate-400 hover:text-white p-0.5"
            >
              <Icon name="x" className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Main Floating Button */}
        <button
          onClick={() => setIsOpen(prev => !prev)}
          className={`flex items-center gap-2.5 px-4 py-3 rounded-full shadow-2xl transition-all transform hover:scale-105 active:scale-95 cursor-pointer border ${
            isOpen
              ? 'bg-slate-900 text-white border-slate-700'
              : 'bg-gradient-to-r from-sky-600 via-sky-500 to-teal-500 hover:from-sky-500 hover:to-teal-400 text-white border-sky-400/30 shadow-sky-900/30'
          }`}
          aria-label={isOpen ? 'Close AI Chat' : 'Open AI Chat'}
        >
          {isOpen ? (
            <>
              <Icon name="x" className="w-5 h-5 text-white" />
              <span className="text-xs font-bold">{isTh ? 'ปิดหน้าต่าง' : 'Close'}</span>
            </>
          ) : (
            <>
              <div className="relative flex items-center justify-center">
                <Icon name="sparkles" className="w-5 h-5 text-white" />
                <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-emerald-400 ring-2 ring-sky-600" />
              </div>
              <span className="text-xs font-extrabold tracking-wide">
                {isTh ? 'AI ตอบคำถาม 24 ชม.' : 'Ask NoName AI'}
              </span>
              {hasUnread && (
                <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping" />
              )}
            </>
          )}
        </button>
      </div>

      {/* Chat Window Dialog */}
      {isOpen && (
        <div
          className={`fixed right-3 sm:right-6 z-40 w-[calc(100vw-24px)] sm:w-[410px] h-[580px] max-h-[calc(100vh-120px)] bg-white rounded-3xl shadow-2xl border border-slate-200/90 flex flex-col overflow-hidden animate-fadeIn transition-all ${
            (currentView === 'home' || currentView === 'services')
              ? 'bottom-24 lg:bottom-20'
              : 'bottom-20'
          }`}
          style={{ backdropFilter: 'blur(20px)' }}
        >
          {/* Header */}
          <div className="bg-gradient-to-r from-slate-900 via-sky-950 to-slate-900 text-white px-4 py-3.5 flex items-center justify-between border-b border-slate-800">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-2xl bg-sky-500/20 border border-sky-400/40 flex items-center justify-center text-sky-300 relative shadow-inner">
                <Icon name="sparkles" className="w-5 h-5" />
                <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-emerald-400 ring-2 ring-slate-900" />
              </div>
              <div>
                <div className="flex items-center gap-1.5">
                  <h3 className="text-sm font-extrabold text-white">NoName Laundry AI</h3>
                  <span className="text-[10px] font-bold px-1.5 py-0.2 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                    24/7
                  </span>
                </div>
                <p className="text-[11px] text-slate-300 flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                  <span>{isTh ? 'พร้อมตอบทุกคำถาม • กรุงเทพฯ & พัทยา' : 'Online • Instant Responses'}</span>
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1">
              <button
                onClick={handleResetChat}
                className="p-1.5 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition"
                title={isTh ? 'ล้างแชท' : 'Reset chat'}
              >
                <Icon name="refresh" className="w-4 h-4" />
              </button>
              <button
                onClick={() => setIsOpen(false)}
                className="p-1.5 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition"
                title={isTh ? 'ย่อหน้าต่าง' : 'Minimize'}
              >
                <Icon name="x" className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Messages Area */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-50/60 text-xs">
            {messages.map((msg) => {
              const isUser = msg.role === 'user';
              return (
                <div
                  key={msg.id}
                  className={`flex ${isUser ? 'justify-end' : 'justify-start items-start gap-2'}`}
                >
                  {!isUser && (
                    <div className="w-7 h-7 rounded-xl bg-sky-100 text-sky-700 flex items-center justify-center shrink-0 mt-0.5 border border-sky-200">
                      <Icon name="sparkles" className="w-3.5 h-3.5" />
                    </div>
                  )}

                  <div
                    className={`max-w-[85%] rounded-2xl p-3 shadow-xs ${
                      isUser
                        ? 'bg-gradient-to-r from-sky-600 to-sky-700 text-white rounded-br-xs'
                        : 'bg-white text-slate-800 border border-slate-200/80 rounded-bl-xs'
                    }`}
                  >
                    {isUser ? (
                      <p className="leading-relaxed whitespace-pre-wrap break-words">{msg.text}</p>
                    ) : (
                      renderFormattedText(msg.text)
                    )}

                    {/* Order Detected Highlight Card */}
                    {msg.orderFound && msg.orderId && (
                      <div className="mt-2.5 p-2 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-emerald-800 font-bold text-[11px]">
                          <Icon name="package" className="w-3.5 h-3.5" />
                          <span>Order #{msg.orderId}</span>
                        </div>
                        <button
                          onClick={() => {
                            if (onNavigate) onNavigate('track');
                            setIsOpen(false);
                          }}
                          className="px-2 py-1 rounded-lg bg-emerald-600 text-white text-[10px] font-bold hover:bg-emerald-700 transition"
                        >
                          {isTh ? 'เปิดดูสถานะ' : 'View Details'}
                        </button>
                      </div>
                    )}

                    <div className={`mt-1 text-[9px] text-right ${isUser ? 'text-sky-200' : 'text-slate-400'}`}>
                      {msg.timestamp}
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Loading Indicator */}
            {isLoading && (
              <div className="flex items-center gap-2 text-slate-500">
                <div className="w-7 h-7 rounded-xl bg-sky-100 text-sky-700 flex items-center justify-center shrink-0 border border-sky-200">
                  <Icon name="sparkles" className="w-3.5 h-3.5" />
                </div>
                <div className="bg-white border border-slate-200 rounded-2xl px-3.5 py-2.5 flex items-center gap-1.5 shadow-xs">
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-bounce" style={{ animationDelay: '0ms' }} />
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-bounce" style={{ animationDelay: '150ms' }} />
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-bounce" style={{ animationDelay: '300ms' }} />
                  <span className="text-[11px] text-slate-400 font-medium ml-1">
                    {isTh ? 'กำลังค้นหาคำตอบ...' : 'NoName AI is replying...'}
                  </span>
                </div>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* Quick Suggestions Chips */}
          {messages.length <= 3 && !isLoading && (
            <div className="p-2.5 bg-white border-t border-slate-100 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              {quickChips.map((chip, idx) => (
                <button
                  key={idx}
                  onClick={() => handleSendMessage(chip.query)}
                  className="whitespace-nowrap px-2.5 py-1 rounded-xl bg-slate-100 hover:bg-sky-50 hover:text-sky-700 text-slate-600 text-[11px] font-bold border border-slate-200 transition shrink-0"
                >
                  {chip.label}
                </button>
              ))}
            </div>
          )}

          {/* Direct Escalation Bar */}
          <div className="px-3 py-1.5 bg-slate-100/80 border-t border-slate-200/60 flex items-center justify-between text-[10px] text-slate-500">
            <span className="font-medium text-slate-600">{isTh ? 'ติดต่อคนขับ / ทีมงานโดยตรง:' : 'Need human help?'}</span>
            <div className="flex items-center gap-3 font-bold">
              <a
                href={CONTACT_CHANNELS.whatsapp.url}
                target="_blank"
                rel="noreferrer"
                className="text-emerald-700 hover:text-emerald-800 flex items-center gap-1"
              >
                <Icon name="whatsapp" className="w-3 h-3 text-emerald-600" />
                <span>WhatsApp</span>
              </a>
              <span className="text-slate-300">•</span>
              <a
                href={CONTACT_CHANNELS.line.url}
                target="_blank"
                rel="noreferrer"
                className="text-green-700 hover:text-green-800 flex items-center gap-1"
              >
                <Icon name="line" className="w-3 h-3 text-green-600" />
                <span>LINE</span>
              </a>
              <span className="text-slate-300">•</span>
              <a
                href="tel:+66808889885"
                className="text-amber-700 hover:text-amber-800 flex items-center gap-1"
              >
                <Icon name="phone" className="w-3 h-3 text-amber-600" />
                <span>Call</span>
              </a>
            </div>
          </div>

          {/* Input Form */}
          <div className="p-3 bg-white border-t border-slate-200 flex items-center gap-2">
            <input
              ref={inputRef}
              type="text"
              value={inputMessage}
              onChange={(e) => setInputMessage(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={isLoading}
              placeholder={isTh ? 'พิมพ์ข้อความ หรือระบุเลขคำสั่งซื้อ...' : 'Ask a question or enter Order ID...'}
              className="flex-1 bg-slate-100 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-500 focus:bg-white transition disabled:opacity-50"
            />
            <button
              onClick={() => handleSendMessage()}
              disabled={!inputMessage.trim() || isLoading}
              className={`p-2.5 rounded-xl transition ${
                inputMessage.trim() && !isLoading
                  ? 'bg-sky-600 hover:bg-sky-500 text-white shadow-md shadow-sky-600/30'
                  : 'bg-slate-100 text-slate-400 cursor-not-allowed'
              }`}
              title={isTh ? 'ส่งข้อความ' : 'Send'}
            >
              <Icon name="send" className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
