import React, { useState, useEffect } from 'react';
import { Icon } from './Icons.jsx';
import { generatePromptPayQrUrl, getLineOaAddFriendUrl, laundryStore } from '../store.js';

export function InvoiceModal({ order, onClose, onMarkPaid, onInvoiceSent }) {
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [sentToast, setSentToast] = useState('');
  const [emailError, setEmailError] = useState('');
  const [sendingEmail, setSendingEmail] = useState(false);
  const [recipientEmail, setRecipientEmail] = useState(order?.email || '');
  const [localBillingSentAt, setLocalBillingSentAt] = useState(order?.billingSentAt || null);
  const [localBillingChannel, setLocalBillingChannel] = useState(order?.billingChannel || null);
  const [beamQrImage, setBeamQrImage] = useState('');
  const [beamQrLoading, setBeamQrLoading] = useState(false);

  const BILLING_UNLOCKED_STATUSES = ['BILLING', 'IN_PROCESS', 'WASHING_DRYING', 'IRONING_FOLDING', 'QUALITY_CHECK', 'READY_FOR_DELIVERY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETED'];

  useEffect(() => {
    setLocalBillingSentAt(order?.billingSentAt || null);
    setLocalBillingChannel(order?.billingChannel || null);
    setRecipientEmail(order?.email || '');
    setEmailError('');
  }, [order?.id, order?.email, order?.billingSentAt, order?.billingChannel]);

  useEffect(() => {
    const unlocked = Boolean(localBillingSentAt || order?.billingSentAt || BILLING_UNLOCKED_STATUSES.includes(order?.status));
    if (!order?.id || order?.paymentStatus === 'PAID' || !unlocked) {
      setBeamQrImage('');
      setBeamQrLoading(false);
      return;
    }
    let cancelled = false;
    setBeamQrLoading(true);
    fetch('/api/payments/beam/create-qr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: order.id,
        originUrl: typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000'
      })
    })
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (!cancelled && data && data.qrImageDataUrl) {
          setBeamQrImage(data.qrImageDataUrl);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setBeamQrLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [order?.id, order?.status, order?.totalPrice, order?.paymentStatus, localBillingSentAt, order?.billingSentAt]);

  // ESC key listener
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' || e.key === 'Esc') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  if (!order) return null;

  const effectiveBillingSentAt = localBillingSentAt || order.billingSentAt;
  const effectiveBillingChannel = localBillingChannel || order.billingChannel;

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
  const paymentUrl = `${origin}/?track=${encodeURIComponent(order.id)}&pay=1`;
  const isPaid = order.paymentStatus === 'PAID';

  const speedLabel = order.turnaroundSpeed === 'same_day'
    ? 'Same Day Express (<18:00)'
    : (order.turnaroundSpeed?.includes('next_day') ? 'Next Day (24h)' : 'Standard (48h)');

  const isPiece = order.unit === 'piece' || order.pricingType === 'piece' || (order.quantity !== null && order.quantity !== undefined && order.quantity > 0);
  const quantity = isPiece ? Number(order.quantity || order.estimatedWeightKg || 1) : null;
  const unitLabel = isPiece ? (order.unit || 'piece') : 'KG';

  const certifiedWeight = order.actualWeightKg !== null && order.actualWeightKg !== undefined
    ? Number(order.actualWeightKg)
    : Number(order.estimatedWeightKg || (isPiece ? 1 : 4.0));

  const minWeight = Number(order.minWeightAppliedKg || (isPiece ? 1 : 4.0));
  const billableWeight = isPiece ? quantity : Math.max(certifiedWeight, minWeight);
  const unitRate = Number(order.pricePerKg || 70);
  const serviceSubtotal = Number(order.serviceSubtotal !== undefined && order.serviceSubtotal !== null ? order.serviceSubtotal : Math.round((isPiece ? quantity : billableWeight) * unitRate));
  const deliveryFee = Number(order.deliveryFee !== undefined && order.deliveryFee !== null ? order.deliveryFee : 0);
  const totalPrice = Number(order.totalPrice || (serviceSubtotal + deliveryFee));

  const subtotalExclTax = Math.round(totalPrice / 1.07);
  const vatAmount = totalPrice - subtotalExclTax;

  const invoiceNumber = `INV-${order.id}`;
  const issueDate = order.createdAt ? new Date(order.createdAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : new Date().toLocaleDateString('en-GB');

  // Nicer, cleaner layout with simple text & prominent gateway link
  const getInvoiceTextSummary = () => {
    const itemsSummary = Array.isArray(order.items) && order.items.length > 0
      ? order.items.map(it => {
          const isPc = it.pricingType === 'piece' || it.unit === 'piece';
          const uLbl = it.unit || (isPc ? 'pc' : 'KG');
          const qtyStr = isPc ? `${it.quantity} ${uLbl}` : `${it.billableAmount || it.estimatedWeightKg || it.quantity} KG`;
          return `• ${it.name || it.serviceName}: ${qtyStr} (฿${it.subtotal || Math.round((it.quantity || it.billableAmount || 1) * (it.rate || it.pricePerKg))} THB)`;
        }).join('\n')
      : `• ${order.serviceName}: ${isPiece ? `${quantity} ${unitLabel}` : `${billableWeight} KG`} (฿${serviceSubtotal} THB)`;

    const addressText = [
      order.condoName,
      order.roomNumber ? `Unit ${order.roomNumber}` : '',
      order.subdistrict || order.district,
      order.city || 'Bangkok'
    ].filter(Boolean).join(', ');

    return `🧺 NoName Laundry Bangkok
Order #${order.id} • Invoice ${invoiceNumber}

Hello ${order.customerName},

Thank you for choosing NoName Laundry! Here is your order & payment summary:

📋 Order Details:
${itemsSummary}
• Turnaround: ${speedLabel}
• Pickup: ${order.pickupDate || 'Scheduled'} (${order.pickupTime || ''})
• Delivery: ${order.deliveryDate || 'Scheduled'} (${order.deliveryTime || ''})
• Delivery Fee: ${deliveryFee > 0 ? `฿${deliveryFee} THB` : 'FREE'}
• Address: ${addressText}
• Handover: ${order.leaveWithJuristic ? '🏢 Leave at Juristic / Front Desk' : '🤝 Meet in person'}

💰 Total Amount: ฿${totalPrice} THB
💳 Payment Status: ${isPaid ? 'PAID ✅' : 'Pending Payment (100% Cashless)'}

${!isPaid ? `👉 Pay Securely Online via Gateway:
${paymentUrl}

(PromptPay QR & Credit / Debit Cards accepted)` : '✨ Payment verified! Your clean laundry is on schedule for delivery.'}

Need assistance? Contact our team:
📞 Phone / WhatsApp: +66 80 888 9885
💬 LINE: @nonamelaundry`;
  };

  // WhatsApp Action
  const handleSendWhatsApp = () => {
    const rawNumber = (order.contactValue || '').replace(/[^0-9]/g, '');
    let formattedPhone = rawNumber;
    if (formattedPhone.startsWith('0')) {
      formattedPhone = '66' + formattedPhone.substring(1);
    }
    const text = encodeURIComponent(getInvoiceTextSummary());
    const waUrl = formattedPhone.length >= 9
      ? `https://wa.me/${formattedPhone}?text=${text}`
      : `https://wa.me/?text=${text}`;

    window.open(waUrl, '_blank');
    recordDispatch('WHATSAPP');
  };

  // LINE Action
  const handleSendLine = () => {
    const lineId = laundryStore.settings?.lineOaId || '@nonamelaundry';
    const text = getInvoiceTextSummary();

    // Copy formatted text to clipboard so staff can paste into LINE OA chat
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text);
      setCopiedText(true);
      setTimeout(() => setCopiedText(false), 3000);
    }

    // Open LINE OA or app
    const lineUrl = getLineOaAddFriendUrl(lineId);
    window.open(lineUrl, '_blank');
    recordDispatch('LINE');
  };

  // Email Action: Dispatches official HTML Tax Invoice & Payment Link directly from server
  const handleSendEmail = async () => {
    if (!order) return;
    const cleanEmail = (recipientEmail || order.email || '').trim();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setEmailError('Please enter a valid customer email address to send the tax invoice.');
      return;
    }
    setEmailError('');
    setSendingEmail(true);
    setSentToast('');
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(order.id)}/send-billing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipientEmail: cleanEmail,
          actualWeightKg: certifiedWeight,
          totalPrice: totalPrice,
          serviceName: order.serviceName,
          items: order.items
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        order.email = cleanEmail;
        recordDispatch('EMAIL', true);
        setSentToast(`✓ Tax invoice & payment link sent automatically to ${cleanEmail}!`);
        setTimeout(() => setSentToast(''), 6000);
      } else {
        const errMsg = data.error || data.reason || 'Email delivery failed on server';
        setEmailError(`⚠️ Email delivery failed: ${errMsg}`);
      }
    } catch (err) {
      console.warn('Send invoice email error:', err);
      setEmailError(`⚠️ Network error sending email: ${err.message}`);
    } finally {
      setSendingEmail(false);
    }
  };

  // Copy Link Action
  const handleCopyPaymentLink = () => {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(paymentUrl);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2500);
    }
  };

  // Print Action
  const handlePrint = () => {
    window.print();
  };

  // Record audit trail event & update dispatch status
  const recordDispatch = async (channelName, skipBackend = false) => {
    const nowIso = new Date().toISOString();
    order.billingSentAt = nowIso;
    order.billingChannel = channelName;
    setLocalBillingSentAt(nowIso);
    setLocalBillingChannel(channelName);

    const note = `Official Tax Invoice (${invoiceNumber}) & Payment Link generated and sent to customer via ${channelName}. Total: ฿${totalPrice} THB.`;
    if (!skipBackend) {
      try {
        await fetch(`/api/orders/${encodeURIComponent(order.id)}/record-invoice-sent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channel: channelName, note })
        });
      } catch (e) {
        console.warn('Record invoice sent error:', e);
      }
    }

    if (onInvoiceSent) {
      onInvoiceSent(order.id, note, channelName, nowIso);
    } else {
      laundryStore.updateOrderStatus(order.id, order.status, note, null, null, {
        billingSentAt: nowIso,
        billingChannel: channelName
      });
    }
    setSentToast(`✓ Invoice & Payment Link dispatched via ${channelName}!`);
    setTimeout(() => setSentToast(''), 4000);
  };

  return (
    <div 
      className="fixed inset-0 z-50 overflow-y-auto bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6 animate-fadeIn"
      onClick={onClose}
    >
      <div 
        className="bg-slate-100 rounded-3xl max-w-3xl w-full shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[95vh]"
        onClick={(e) => e.stopPropagation()}
      >
        
        {/* Top Control Bar (Hidden when Printing) */}
        <div className="px-6 py-4 bg-slate-900 text-white flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 shrink-0 print:hidden">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-sky-500/20 text-sky-400 flex items-center justify-center font-bold">
              <Icon name="fileText" className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-mono text-sm sm:text-base font-black text-sky-400">
                  {invoiceNumber}
                </span>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                  isPaid ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' : 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                }`}>
                  {isPaid ? 'PAID' : 'PAYMENT DUE'}
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                Order #{order.id} • {order.customerName}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={handlePrint}
              className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition flex items-center gap-1.5 border border-slate-700"
              title="Print or Save PDF"
            >
              <Icon name="printer" className="w-3.5 h-3.5 text-slate-300" />
              <span>Print / PDF</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition flex items-center gap-1"
              title="Close (Esc)"
            >
              <span className="hidden sm:inline text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">ESC</span>
              <Icon name="x" className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Invoice Dispatch Status Ribbon */}
        {effectiveBillingSentAt && (
          <div className="bg-emerald-600 text-white text-xs font-bold px-6 py-2.5 flex items-center justify-between border-b border-emerald-700 print:hidden animate-fadeIn">
            <div className="flex items-center gap-2">
              <Icon name="checkCircle" className="w-4 h-4 text-emerald-200" />
              <span>✓ Tax Invoice already dispatched to customer via {effectiveBillingChannel || 'Email'} ({new Date(effectiveBillingSentAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} at {new Date(effectiveBillingSentAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })})</span>
            </div>
            <span className="text-[10px] bg-emerald-800/90 text-white px-2 py-0.5 rounded font-mono uppercase tracking-wider border border-emerald-500">
              DISPATCHED ✓
            </span>
          </div>
        )}

        {/* Action Dispatch Toolbar (Hidden when Printing) */}
        <div className="px-6 py-3 bg-white border-b border-slate-200 flex items-center justify-between gap-3 flex-wrap shrink-0 print:hidden">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs font-bold text-slate-500 mr-1 flex items-center gap-1">
              <Icon name="send" className="w-3.5 h-3.5 text-sky-600" />
              <span>Send Invoice via:</span>
            </span>

            {/* WhatsApp */}
            <button
              type="button"
              onClick={handleSendWhatsApp}
              className={`px-3 py-1.5 rounded-xl border text-xs font-bold transition flex items-center gap-1.5 shadow-2xs ${
                effectiveBillingSentAt && effectiveBillingChannel === 'WHATSAPP'
                  ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                  : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border-emerald-300'
              }`}
            >
              <Icon name="whatsapp" className="w-3.5 h-3.5 text-emerald-600" />
              <span>{effectiveBillingSentAt && effectiveBillingChannel === 'WHATSAPP' ? '✓ WhatsApp (Resend)' : 'WhatsApp'}</span>
            </button>

            {/* LINE */}
            <button
              type="button"
              onClick={handleSendLine}
              className={`px-3 py-1.5 rounded-xl border text-xs font-bold transition flex items-center gap-1.5 shadow-2xs ${
                effectiveBillingSentAt && effectiveBillingChannel === 'LINE'
                  ? 'bg-green-100 text-green-900 border-green-300'
                  : 'bg-green-50 hover:bg-green-100 text-green-800 border-green-300'
              }`}
            >
              <Icon name="line" className="w-3.5 h-3.5 text-green-600" />
              <span>{effectiveBillingSentAt && effectiveBillingChannel === 'LINE' ? '✓ LINE OA (Resend)' : 'LINE OA'} {copiedText && <span className="text-[10px] text-green-700 font-extrabold">(Copied!)</span>}</span>
            </button>

            {/* Email */}
            <button
              type="button"
              disabled={sendingEmail}
              onClick={handleSendEmail}
              className={`px-3.5 py-1.5 rounded-xl text-white text-xs font-bold transition flex items-center gap-1.5 shadow-sm ${
                effectiveBillingSentAt && effectiveBillingChannel === 'EMAIL'
                  ? 'bg-emerald-700 hover:bg-emerald-600'
                  : 'bg-sky-600 hover:bg-sky-500 disabled:opacity-50'
              }`}
              title="Automatically send official Tax Invoice & Payment Link directly to customer via email"
            >
              <Icon name={effectiveBillingSentAt && effectiveBillingChannel === 'EMAIL' ? 'check' : 'mail'} className="w-3.5 h-3.5 text-white" />
              <span>{sendingEmail ? 'Sending Email...' : (effectiveBillingSentAt && effectiveBillingChannel === 'EMAIL' ? '✓ Invoice Sent via Email (Resend)' : 'Send Invoice via Email')}</span>
            </button>
          </div>

          {/* Copy Direct Payment Link */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCopyPaymentLink}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1.5 border ${
                copiedLink
                  ? 'bg-emerald-600 text-white border-emerald-600 shadow-sm'
                  : 'bg-slate-900 hover:bg-slate-800 text-white border-slate-900 shadow-sm'
              }`}
            >
              <Icon name={copiedLink ? 'check' : 'copy'} className="w-3.5 h-3.5" />
              <span>{copiedLink ? 'Payment Link Copied!' : 'Copy Payment Link'}</span>
            </button>
          </div>
        </div>

        {/* Email Recipient Configuration Bar */}
        <div className="bg-slate-50 border-b border-slate-200 px-6 py-2 flex flex-wrap items-center justify-between gap-3 text-xs print:hidden">
          <div className="flex items-center gap-2 flex-1 min-w-[280px]">
            <span className="font-bold text-slate-600 text-[11px] whitespace-nowrap flex items-center gap-1">
              <Icon name="mail" className="w-3.5 h-3.5 text-slate-500" />
              <span>Customer Email for Invoice:</span>
            </span>
            <input
              type="email"
              value={recipientEmail}
              onChange={(e) => {
                setRecipientEmail(e.target.value);
                if (emailError) setEmailError('');
              }}
              placeholder="e.g. customer@gmail.com"
              className="flex-1 max-w-sm px-2.5 py-1 rounded-lg border border-slate-300 bg-white text-slate-800 text-xs font-mono focus:outline-none focus:border-sky-500 shadow-2xs"
            />
          </div>
          {effectiveBillingSentAt && (
            <div className="text-[11px] text-slate-500 flex items-center gap-1">
              <Icon name="check" className="w-3.5 h-3.5 text-emerald-600" />
              <span>Dispatched via <strong className="text-slate-800">{effectiveBillingChannel}</strong> on {new Date(effectiveBillingSentAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
          )}
        </div>

        {/* Email Error Banner */}
        {emailError && (
          <div className="bg-rose-50 border-b border-rose-200 text-rose-800 text-xs font-semibold px-6 py-2.5 flex items-center justify-between animate-fadeIn print:hidden">
            <div className="flex items-center gap-2">
              <Icon name="alertTriangle" className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{emailError}</span>
            </div>
            <button type="button" onClick={() => setEmailError('')} className="text-rose-600 hover:text-rose-900 font-bold ml-2">✕</button>
          </div>
        )}

        {/* Toast Feedback */}
        {sentToast && (
          <div className="bg-emerald-600 text-white text-xs font-bold px-6 py-2 flex items-center justify-between animate-fadeIn print:hidden">
            <div className="flex items-center gap-2">
              <Icon name="check" className="w-4 h-4 text-emerald-200" />
              <span>{sentToast}</span>
            </div>
            <button type="button" onClick={() => setSentToast('')} className="text-emerald-200 hover:text-white">
              <Icon name="x" className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* PRINTABLE INVOICE SHEET (A4 Aspect Ratio Container) */}
        <div className="p-4 sm:p-8 overflow-y-auto flex-1 bg-slate-100 print:p-0 print:bg-white print:overflow-visible">
          <div className="max-w-2xl mx-auto bg-white rounded-2xl shadow-md border border-slate-200 p-6 sm:p-8 text-slate-800 print:shadow-none print:border-none print:p-0 print:max-w-full">
            
            {/* INVOICE HEADER */}
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 pb-6 border-b border-slate-200">
              <div>
                <img 
                  src="/images/logo.png" 
                  alt="NoName Laundry" 
                  onError={(e) => {
                    if (!e.target.dataset.tried) {
                      e.target.dataset.tried = '1';
                      e.target.src = '/public/images/logo.png';
                    } else if (e.target.dataset.tried === '1') {
                      e.target.dataset.tried = '2';
                      e.target.src = '/images/logo_cropped.png';
                    }
                  }}
                  className="h-12 w-auto object-contain mb-1.5"
                />
                <div className="text-xs font-semibold text-slate-500">(Bangkok)</div>
              </div>

              <div className="text-left sm:text-right space-y-1">
                <div className="inline-block px-3 py-1 rounded-xl font-extrabold text-xs tracking-wider uppercase border text-right">
                  {isPaid ? (
                    <span className="text-emerald-700 bg-emerald-50 border-emerald-300">
                      RECEIPT (PAID)
                    </span>
                  ) : (
                    <span className="text-amber-800 bg-amber-50 border-amber-300">
                      INVOICE / PAYMENT DUE
                    </span>
                  )}
                </div>

                <div className="font-mono text-base font-black text-slate-900">
                  {invoiceNumber}
                </div>
                <div className="text-xs text-slate-600">
                  Issue Date: <strong>{issueDate}</strong>
                </div>
                <div className="text-xs text-slate-600">
                  Order Ref: <strong className="font-mono">{order.id}</strong>
                </div>
              </div>
            </div>

            {/* CUSTOMER & DELIVERY SCHEDULE DETAILS */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 py-5 border-b border-slate-200 text-xs">
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                <span className="text-slate-400 uppercase font-bold text-[10px] tracking-wider block mb-1">
                  Billed To / Customer Information
                </span>
                <div className="font-extrabold text-slate-900 text-sm">{order.customerName}</div>
                <div className="text-slate-700 font-semibold mt-0.5">{order.condoName || ((order.city || 'Bangkok') + ' Residence')}</div>
                <div className="text-slate-600">Unit / Room: {order.roomNumber || 'Lobby Reception'}</div>
                <div className="text-slate-500">{order.subdistrict ? `${order.subdistrict}, ` : ''}{order.district ? `${order.district}, ` : ''}{order.city || 'Bangkok'} {order.postalCode ? `(📮 ${order.postalCode})` : ''}</div>
                <div className="mt-1 pt-1 border-t border-slate-200 text-[11px] text-slate-600">
                  Contact: <strong className="uppercase">{order.contactChannel}</strong> ({order.contactValue})
                  {order.email && <div className="text-slate-500">{order.email}</div>}
                </div>
                {order.leaveWithJuristic && (
                  <div className="mt-1.5 inline-block px-2 py-0.5 rounded bg-sky-100 text-sky-800 font-bold text-[10px]">
                    ✓ Juristic Reception Drop-Off Authorized
                  </div>
                )}
              </div>

              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex flex-col justify-between">
                <div>
                  <span className="text-slate-400 uppercase font-bold text-[10px] tracking-wider block mb-1">
                    Pickup & Delivery Timetable
                  </span>
                  <div className="space-y-1">
                    <div>
                      <span className="text-slate-500 font-medium">Pickup Window:</span>
                      <div className="font-bold text-slate-900">{order.pickupDate} • {order.pickupTime}</div>
                    </div>
                    <div className="mt-1.5">
                      <span className="text-slate-500 font-medium">Scheduled Delivery:</span>
                      <div className="font-extrabold text-sky-700">{order.deliveryDate} • {order.deliveryTime}</div>
                    </div>
                  </div>
                </div>

                {order.specialInstructions && (
                  <div className="mt-2 text-[11px] text-slate-600 italic bg-white p-2 rounded border border-slate-200">
                    "{order.specialInstructions}"
                  </div>
                )}
              </div>
            </div>

            {/* ITEMIZED SERVICE TABLE */}
            <div className="py-5 border-b border-slate-200">
              <span className="text-slate-400 uppercase font-bold text-[10px] tracking-wider block mb-2">
                {isPiece ? 'Certified Service Specifications & Item Quantity' : 'Certified Service Specifications & Certified Weight'}
              </span>

              <table className="w-full text-xs text-left">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] font-bold text-slate-500 uppercase">
                    <th className="py-2 pr-2">Item Description</th>
                    <th className="py-2 px-2 text-center">{isPiece ? 'Intake Qty' : 'Scale Weight'}</th>
                    <th className="py-2 px-2 text-center">{isPiece ? 'Billable Qty' : 'Billable Weight'}</th>
                    <th className="py-2 px-2 text-right">Unit Rate</th>
                    <th className="py-2 pl-2 text-right">Amount (THB)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {Array.isArray(order.items) && order.items.length > 0 ? (
                    order.items.map((it, idx) => {
                      const itIsPiece = it.pricingType === 'piece' || it.unit === 'piece';
                      const itUnit = it.unit || (itIsPiece ? 'pc' : 'KG');
                      const itQty = itIsPiece ? it.quantity : (it.estimatedWeightKg || it.billableAmount || 1);
                      const itBillable = it.billableAmount || itQty;

                      return (
                        <tr key={idx}>
                          <td className="py-3 pr-2">
                            <div className="font-extrabold text-slate-900">{it.serviceName}</div>
                            <div className="text-[11px] text-slate-500">
                              Turnaround: <span className="font-bold text-sky-700">{speedLabel}</span>
                            </div>
                            <div className="text-[10px] text-slate-400">
                              {itIsPiece ? 'Specialized linen / garment sanitization & protective packaging' : 'Certified facility wash, tumble dry & packaging'}
                            </div>
                          </td>
                          <td className="py-3 px-2 text-center font-mono font-bold text-slate-700">
                            {itQty} {itUnit}
                          </td>
                          <td className="py-3 px-2 text-center font-mono font-bold text-slate-900">
                            {itBillable} {itUnit}
                          </td>
                          <td className="py-3 px-2 text-right font-mono text-slate-700">
                            ฿{it.pricePerKg} / {itUnit}
                          </td>
                          <td className="py-3 pl-2 text-right font-mono font-extrabold text-slate-900">
                            ฿{it.subtotal}
                          </td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td className="py-3 pr-2">
                        <div className="font-extrabold text-slate-900">{order.serviceName}</div>
                        <div className="text-[11px] text-slate-500">
                          Turnaround: <span className="font-bold text-sky-700">{speedLabel}</span>
                        </div>
                        <div className="text-[10px] text-slate-400">
                          {isPiece ? 'Specialized linen / garment sanitization & protective packaging' : 'Certified facility wash, tumble dry & packaging'}
                        </div>
                      </td>
                      <td className="py-3 px-2 text-center font-mono font-bold text-slate-700">
                        {isPiece ? `${quantity} ${unitLabel}` : `${certifiedWeight} KG`}
                      </td>
                      <td className="py-3 px-2 text-center font-mono font-bold text-slate-900">
                        {isPiece ? `${quantity} ${unitLabel}` : `${billableWeight} KG`}
                        {!isPiece && billableWeight > certifiedWeight && (
                          <span className="block text-[9px] text-amber-700 font-normal">
                            (Min {minWeight} KG applied)
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-2 text-right font-mono text-slate-700">
                        ฿{unitRate} / {unitLabel}
                      </td>
                      <td className="py-3 pl-2 text-right font-mono font-extrabold text-slate-900">
                        ฿{serviceSubtotal}
                      </td>
                    </tr>
                  )}

                  {/* Bangkok Fixed Pickup & Delivery Fee */}
                  <tr>
                    <td className="py-3 pr-2" colSpan={4}>
                      <div className="font-extrabold text-slate-900 flex items-center gap-1.5">
                        <Icon name="truck" className="w-3.5 h-3.5 text-sky-600" />
                        <span>Fixed Pickup & Delivery ({order.city || 'Bangkok'} · {order.subdistrict || order.district || 'Zone'} - {order.postalCode || '10110'})</span>
                      </div>
                      <div className="text-[10px] text-slate-400">
                        Flat-rate two-way courier to condominium lobby / juristic reception
                      </div>
                    </td>
                    <td className="py-3 pl-2 text-right font-mono font-extrabold text-slate-900">
                      {deliveryFee > 0 ? (
                        <span>฿{deliveryFee}</span>
                      ) : (
                        <span className="text-emerald-600 font-bold">FREE</span>
                      )}
                    </td>
                  </tr>
                </tbody>
              </table>

              {/* FINANCIAL TOTALS */}
              <div className="mt-4 pt-3 border-t border-slate-100 flex flex-col items-end text-xs space-y-1">
                <div className="flex justify-between w-64 text-slate-500">
                  <span>Subtotal (Excl. VAT):</span>
                  <span className="font-mono">฿{subtotalExclTax} THB</span>
                </div>
                <div className="flex justify-between w-64 text-slate-500">
                  <span>VAT 7% (Included):</span>
                  <span className="font-mono">฿{vatAmount} THB</span>
                </div>
                <div className="flex justify-between w-64 pt-2 border-t border-slate-200 text-sm font-black text-slate-900">
                  <span>Total Amount Due:</span>
                  <span className="font-mono text-base text-emerald-600">฿{totalPrice} THB</span>
                </div>
              </div>
            </div>

            {/* 100% CASHLESS PAYMENT GATEWAY & LOCAL BANK SECTION */}
            <div className="py-5 border-b border-slate-200">
              <div className="p-4 rounded-2xl bg-gradient-to-br from-slate-900 to-sky-950 text-white space-y-3 shadow-sm print:bg-none print:text-slate-900 print:border print:border-slate-300">
                <div className="flex items-center justify-between border-b border-white/10 pb-2.5 print:border-slate-300">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-bold">
                      100% Cashless Gateway
                    </span>
                    <span className="text-xs text-slate-300 font-semibold print:text-slate-700">
                      Beam Checkout (Thailand — PromptPay QR & Cards)
                    </span>
                  </div>
                  <span className={`text-xs font-black uppercase ${isPaid ? 'text-emerald-400' : 'text-amber-400'}`}>
                    {isPaid ? '✓ Status: Paid' : '⏳ Status: Unpaid'}
                  </span>
                </div>

                {isPaid ? (
                  <div className="p-4 rounded-xl bg-emerald-500/15 border border-emerald-400/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:bg-emerald-50 print:border-emerald-300 print:text-slate-900">
                    <div className="space-y-1 text-xs">
                      <div className="font-black text-emerald-300 text-sm flex items-center gap-2 print:text-emerald-800">
                        <Icon name="check" className="w-4 h-4 text-emerald-400" />
                        <span>Payment Verified &amp; Cleared in Full (฿{totalPrice} THB)</span>
                      </div>
                      <div className="text-[11px] text-slate-300 print:text-slate-600">
                        Method: <strong>{order.paymentMethod || 'Beam Checkout (PromptPay / Card)'}</strong>
                        {order.paymentRef ? ` • Ref: ${order.paymentRef}` : ''}
                      </div>
                    </div>
                    <div className="px-3 py-1.5 rounded-lg bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 font-mono text-xs font-extrabold shrink-0 print:text-emerald-800 print:border-emerald-400">
                      Official Receipt: #RCP-{order.id}
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-center">
                    
                    {/* PromptPay QR Code preview */}
                    <div className="sm:col-span-4 text-center">
                      <div className="bg-white p-2.5 rounded-xl inline-block shadow-md">
                        {beamQrLoading ? (
                          <div className="w-32 h-32 flex flex-col items-center justify-center text-[10px] font-bold text-sky-700 gap-2">
                            <div className="w-6 h-6 rounded-full border-2 border-sky-600 border-t-transparent animate-spin" />
                            <span>Loading Beam QR...</span>
                          </div>
                        ) : (
                          <img
                            src={beamQrImage || `https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=10&data=${encodeURIComponent(paymentUrl)}`}
                            alt="Scan to Pay via Thai Mobile Banking"
                            className="w-32 h-32 mx-auto rounded"
                          />
                        )}
                      </div>
                      <span className="block text-[10px] text-slate-300 mt-1 font-semibold print:text-slate-600">
                        {beamQrLoading
                          ? 'Generating Official Beam PromptPay QR...'
                          : beamQrImage
                            ? 'Scan with any Thai Mobile Banking App (PromptPay)'
                            : 'Scan to Open Online Payment Page'}
                      </span>
                    </div>

                    {/* Payment Methods & Direct Link */}
                    <div className="sm:col-span-8 space-y-2.5 text-xs">
                      <div className="text-slate-200 print:text-slate-800 leading-relaxed">
                        <strong>Choose Your Preferred Payment Method Online:</strong>
                        <ul className="list-disc list-inside text-[11px] text-slate-300 print:text-slate-600 mt-1 space-y-0.5">
                          <li><strong>PromptPay QR Code:</strong> K PLUS, SCB EASY, Krungthai NEXT, Bangkok Bank, TTB</li>
                          <li><strong>Credit / Debit Card:</strong> Visa, Mastercard, JCB (Encrypted with 3D-Secure)</li>
                        </ul>
                      </div>

                      {/* Clickable Payment Gateway Link */}
                      <div className="p-3 rounded-xl bg-white/10 border border-white/15 print:bg-slate-100 print:border-slate-300 print:text-slate-900 space-y-1">
                        <div className="text-[10px] text-slate-400 uppercase font-bold tracking-wider print:text-slate-500">
                          Direct Online Payment Link (Customer Checkout):
                        </div>
                        <a
                          href={paymentUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono text-xs text-sky-300 hover:text-sky-200 underline break-all font-bold block print:text-sky-800"
                        >
                          {paymentUrl}
                        </a>
                      </div>
                    </div>

                  </div>
                )}

              </div>
            </div>

            {/* INVOICE FOOTER & TERMS */}
            <div className="pt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-[10px] text-slate-400">
              <div>
                <div>• This is a computer-generated invoice/receipt. No signature required.</div>
                <div>• Couriers are strictly cashless and do not collect cash upon delivery.</div>
              </div>
              <div className="text-left sm:text-right font-medium">
                <div>NoName Laundry (Bangkok)</div>
                <div>Questions? Visit nonamelaundry.com</div>
              </div>
            </div>

          </div>
        </div>

        {/* Modal Bottom Bar (Hidden when Printing) */}
        <div className="px-6 py-4 bg-white border-t border-slate-200 flex items-center justify-between shrink-0 print:hidden">
          <div className="text-xs text-slate-500">
            Total: <strong className="text-slate-900 font-bold">฿{totalPrice} THB</strong> • {isPaid ? 'Payment Verified' : 'Awaiting Online Settlement'}
          </div>

          <div className="flex items-center gap-2">
            {!isPaid && onMarkPaid && (
              <button
                type="button"
                onClick={() => {
                  onMarkPaid(order.id, 'PromptPay QR (Direct Gateway)');
                  onClose();
                }}
                className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-sm transition"
              >
                Mark as Paid
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 text-xs font-bold transition"
            >
              Close
            </button>
          </div>
        </div>

      </div>
    </div>
  );
}
