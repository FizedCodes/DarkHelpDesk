declare module "@novnc/novnc" {
  export default class RFB {
    constructor(
      target: HTMLElement,
      url: string,
      options?: { credentials?: { password?: string } },
    );
    viewOnly: boolean;
    scaleViewport: boolean;
    clipViewport: boolean;
    qualityLevel: number;
    compressionLevel: number;
    disconnect(): void;
    sendCtrlAltDel(): void;
    clipboardPasteFrom(text: string): void;
    addEventListener(type: string, listener: (event: Event & { detail?: { text?: string } }) => void): void;
  }
}
