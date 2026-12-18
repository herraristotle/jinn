import { useEffect, useState } from "react"
import { authFetch } from "@/lib/auth"

// Poll for WhatsApp QR code when WhatsApp connector is configured
export function useWhatsappQr(whatsapp: { authDir?: string; allowFrom?: string[] } | undefined) {
  const [waQr, setWaQr] = useState<string | null>(null)
  const [waStatus, setWaStatus] = useState<string>("unknown")

  useEffect(() => {
    if (!whatsapp) return
    let cancelled = false

    async function checkQr() {
      try {
        const statusRes = await authFetch("/api/status")
        const status = await statusRes.json()
        const connStatus = status?.connectors?.whatsapp?.status
        if (!cancelled) setWaStatus(connStatus ?? "unknown")

        if (connStatus === "qr_pending") {
          const qrRes = await authFetch("/api/connectors/whatsapp/qr")
          const data = await qrRes.json()
          if (!cancelled) setWaQr(data.qr)
        } else {
          if (!cancelled) setWaQr(null)
        }
      } catch {
        // non-fatal
      }
    }

    void checkQr()
    const interval = setInterval(() => { void checkQr() }, 10000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [whatsapp])

  return { waQr, waStatus }
}
