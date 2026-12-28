import { describe, expect, it } from "vitest";
import {
  injectBaseHref,
  rewriteHtmlUrls,
  rewriteLocation,
  rewriteSetCookie,
  stripFrameAncestors,
  stripFrameHeaders,
  tlsServerName,
} from "../server/src/remote/proxy.js";

describe("LAN tunnel TLS and same-origin preview rewrites", () => {
  it("omits TLS servername for IPv4 and IPv6 literals and keeps hostnames", () => {
    expect(tlsServerName("10.0.0.1")).toBeUndefined();
    expect(tlsServerName("::1")).toBeUndefined();
    expect(tlsServerName("router.local")).toBe("router.local");
  });

  it("strips x-frame-options and CSP frame-ancestors including report-only", () => {
    const headers = stripFrameHeaders({
      "content-type": "text/html",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; frame-ancestors 'none'; img-src *",
      "content-security-policy-report-only": "frame-ancestors 'none'; script-src 'self'",
    });
    expect(headers["x-frame-options"]).toBeUndefined();
    expect(String(headers["content-security-policy"])).toContain("default-src 'self'");
    expect(String(headers["content-security-policy"])).not.toMatch(/frame-ancestors/i);
    expect(String(headers["content-security-policy-report-only"])).toContain("script-src 'self'");
    expect(String(headers["content-security-policy-report-only"])).not.toMatch(/frame-ancestors/i);
    expect(stripFrameAncestors("frame-ancestors 'none'; default-src 'self'")).toBe("default-src 'self'");
  });

  it("rewrites Location, Set-Cookie, and root-relative HTML links under the preview prefix", () => {
    const tunnel = { id: "abc", targetIp: "10.0.0.1", targetPort: 443 };
    expect(rewriteLocation("/login.php", tunnel)).toBe("/api/tunnels/abc/preview/login.php");
    expect(rewriteLocation("https://10.0.0.1/admin?tab=wan", tunnel)).toBe("/api/tunnels/abc/preview/admin?tab=wan");
    expect(rewriteLocation("https://example.com/out", tunnel)).toBe("https://example.com/out");

    expect(rewriteSetCookie("sid=1; Path=/; Domain=10.0.0.1; HttpOnly", "abc")).toBe(
      "sid=1; Path=/api/tunnels/abc/preview; HttpOnly",
    );
    expect(rewriteSetCookie("sid=1; Path=/cgi-bin; Secure", "abc")).toBe("sid=1; Path=/api/tunnels/abc/preview/cgi-bin; Secure");

    const html = injectBaseHref(
      rewriteHtmlUrls(
        '<html><head></head><body><a href="/login.php">in</a><img src="/logo.png"><form action="/login.php"></form><script src="//cdn.example/app.js"></script></body></html>',
        "abc",
      ),
      "abc",
    );
    expect(html).toContain('<base href="/api/tunnels/abc/preview/">');
    expect(html).toContain('href="/api/tunnels/abc/preview/login.php"');
    expect(html).toContain('src="/api/tunnels/abc/preview/logo.png"');
    expect(html).toContain('action="/api/tunnels/abc/preview/login.php"');
    expect(html).toContain('src="//cdn.example/app.js"');
  });
});
