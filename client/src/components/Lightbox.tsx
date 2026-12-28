export function Lightbox({ src, onClose }: { src: string; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" onClick={onClose}>
      <img src={src} alt="Monitor capture" className="max-h-full max-w-full rounded-lg border border-[var(--line)]" />
    </div>
  );
}
