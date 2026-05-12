import React from 'react'
import { Link } from 'react-router-dom'
import supabase from '@services/supabase'
import { resolveTransactionBookingStatus } from '@services/supabase/transactions.service'
import { ROUTES } from '@utils/constants'
import { withStorageImageWidth } from '@utils/artistImages'

function normalizeManagerBookingStatus(quote, transaction) {
  const transactionStatus = resolveTransactionBookingStatus(transaction)

  if (quote?.appointment_id) return 'confirmed'
  if (quote?.status === 'deposit_paid') return 'deposit_paid'
  if (quote?.status === 'confirmed') return 'confirmed'
  if (quote?.status === 'accepted' && transactionStatus === 'deposit_paid') return 'deposit_paid'
  if (quote?.status === 'accepted' && transactionStatus === 'confirmed') return 'confirmed'
  return quote?.status || 'pending'
}

function BookingStatusBadge({ status }) {
  if (status === 'deposit_paid') {
    return (
      <span className="inline-flex rounded-full border border-emerald-500/35 bg-emerald-500/10 px-3 py-1 text-xs font-medium uppercase tracking-[0.14em] text-emerald-300">
        Deposit Paid
      </span>
    )
  }

  if (status === 'quoted') {
    return (
      <span className="inline-flex rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-medium uppercase tracking-[0.14em] text-amber-300">
        Awaiting Deposit
      </span>
    )
  }

  return (
    <span className="inline-flex rounded-full border border-cyan-400/30 bg-cyan-400/10 px-3 py-1 text-xs font-medium uppercase tracking-[0.14em] text-cyan-200">
      New Inquiry
    </span>
  )
}

export default function InquiriesPage() {
  const [rows, setRows] = React.useState([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')

    Promise.all([
      supabase
        .from('quotes')
        .select('id, status, appointment_id, created_at, design_description, placement, size, preferred_date, quoted_price, deposit_amount, reference_image_url, clients(name), artists(name)')
        .order('created_at', { ascending: false })
        .limit(200),
      supabase
        .from('transactions')
        .select('transaction_id, payment_method, status, amount, gateway_response'),
    ])
      .then(([quotesRes, transactionsRes]) => {
        if (cancelled) return

        if (quotesRes.error || transactionsRes.error) {
          setError(quotesRes.error?.message || transactionsRes.error?.message || 'Failed to load booking requests.')
          return
        }

        const transactionMap = new Map(
          (transactionsRes.data || []).map((transaction) => [transaction.transaction_id, transaction])
        )

        const normalizedRows = (quotesRes.data || [])
          .map((quote) => {
            const transaction = transactionMap.get(`booking-${quote.id}`) || null
            return {
              ...quote,
              booking_transaction: transaction,
              normalized_status: normalizeManagerBookingStatus(quote, transaction),
            }
          })
          .filter(
            (quote) =>
              !quote.appointment_id &&
              ['pending', 'quoted', 'deposit_paid'].includes(quote.normalized_status)
          )

        setRows(normalizedRows)
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err?.message || 'Failed to load booking requests.')
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [])

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="h-10 w-56 animate-pulse rounded-full bg-white/10" />
        <div className="grid gap-4">
          {[1, 2, 3].map((item) => (
            <div key={item} className="h-48 animate-pulse rounded-2xl border border-white/10 bg-white/5" />
          ))}
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="rounded-2xl border border-cyan-400/25 bg-cyan-950/20 px-6 py-8">
        <h1 className="text-2xl font-semibold text-cyan-100">Could not load booking requests</h1>
        <p className="mt-3 text-sm text-cyan-50/80">{error}</p>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <header className="border-b border-[#8FC9E6]/10 pb-5">
        <p className="text-xs font-semibold uppercase tracking-[0.28em] text-[#67E8F9]">Manager Console</p>
        <h1 className="mt-2 text-3xl font-semibold text-white">Booking Requests</h1>
        <p className="mt-2 text-sm text-[#C9DCEA]/60">
          Review new inquiries, quotes awaiting deposit, and deposit-paid bookings that are ready for acceptance.
        </p>
      </header>

      {rows.length === 0 ? (
        <div className="ink-panel ink-panel-accent rounded-[28px] p-6">
          <p className="text-sm text-white/60">No booking requests to review right now.</p>
        </div>
      ) : (
        <ul className="space-y-4">
          {rows.map((request) => (
            <li key={request.id} className="overflow-hidden rounded-[28px] border border-[#8FC9E6]/10 bg-[#0B111B] shadow-[0_0_0_1px_rgba(103,232,249,0.03)]">
              <div className="grid gap-4 p-5 md:grid-cols-[150px_minmax(0,1fr)]">
                <div className="aspect-[4/5] overflow-hidden rounded-2xl bg-black">
                  {request.reference_image_url ? (
                    <img
                      src={withStorageImageWidth(request.reference_image_url)}
                      alt={`Preview for ${request.clients?.name || 'client'}`}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center px-3 text-center text-xs uppercase tracking-[0.12em] text-white/35">
                      No warped preview
                    </div>
                  )}
                </div>

                <div className="min-w-0">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-sm text-white">
                        {request.clients?.name || 'Client'} {'->'} {request.artists?.name || 'Artist TBD'}
                      </p>
                      <p className="mt-1 text-xs uppercase tracking-[0.12em] text-[#67E8F9]">
                        {request.normalized_status === 'deposit_paid'
                          ? 'Pending acceptance after deposit'
                          : request.normalized_status === 'quoted'
                            ? 'Quote sent - waiting for client deposit'
                            : 'New client inquiry - manager review needed'}
                      </p>
                    </div>
                    <Link
                      to={ROUTES.ADMIN_INQUIRY_DETAIL(request.id)}
                      className="text-xs uppercase tracking-[0.12em] text-[#67E8F9] transition hover:text-[#A8F6FF]"
                    >
                      Review details
                    </Link>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center gap-3">
                    <BookingStatusBadge status={request.normalized_status} />
                  </div>

                  <div className="mt-4 grid gap-2 text-xs text-white/60 sm:grid-cols-3">
                    <p>
                      Quote: <span className="text-white/80">₱{Number(request.quoted_price || 0).toLocaleString('en-PH')}</span>
                    </p>
                    <p>
                      Deposit: <span className="text-white/80">₱{Number(request.deposit_amount || 0).toLocaleString('en-PH')}</span>
                    </p>
                    <p>
                      Payment method: <span className="text-white/80">{request.booking_transaction?.payment_method || 'Not paid yet'}</span>
                    </p>
                    <p>
                      Placement: <span className="text-white/80">{request.placement || 'Not set'}</span>
                    </p>
                    <p>
                      Size: <span className="text-white/80">{request.size || 'Not set'}</span>
                    </p>
                    <p>
                      Date: <span className="text-white/80">{request.preferred_date || 'Flexible'}</span>
                    </p>
                  </div>

                  <p className="mt-4 line-clamp-3 text-sm text-white/70">
                    {request.design_description || 'No design description provided.'}
                  </p>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
