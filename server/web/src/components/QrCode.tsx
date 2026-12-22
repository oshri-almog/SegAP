/* A QR code of a text (the enrollment deep link), rendered with the `qrcode` library. */
import { Image, Loader, Paper } from "@mantine/core";
import QRCode from "qrcode";
import { useEffect, useState } from "react";

export function QrCode({ text, size = 220 }: { text: string; size?: number }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    QRCode.toDataURL(text, { width: size * 2, margin: 1, errorCorrectionLevel: "M", color: { dark: "#000000", light: "#ffffff" } })
      .then((u) => {
        if (alive) setUrl(u);
      })
      .catch(() => {
        if (alive) setUrl(null);
      });
    return () => {
      alive = false;
    };
  }, [text, size]);
  return (
    <Paper withBorder p={6} radius="md" bg="white" w={size + 14}>
      {url ? <Image src={url} w={size} h={size} alt="QR code" /> : <Loader size="sm" m="md" />}
    </Paper>
  );
}
