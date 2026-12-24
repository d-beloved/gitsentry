const GREEN = "#37ff8b";

/** Top bar of every email. Many inboxes don't show SVG, so the logo is a PNG served by the web app. */
export function emailHeader(siteUrl: string | undefined, label?: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0a0c10;border-bottom:3px solid ${GREEN}">
      <tr>
        <td style="padding:18px 28px">
          <a href="${siteUrl}" style="color:#ffffff;font-size:17px;font-weight:800;text-decoration:none"><img src="${siteUrl}/email-logo.png" width="32" height="32" alt="" style="display:inline-block;vertical-align:middle;margin-right:10px;border:0;border-radius:7px"><span style="vertical-align:middle;color:#ffffff">Gitsentry<span style="color:${GREEN}">.dev</span></span></a>
        </td>${label ? `
        <td align="right" style="padding:18px 28px;color:#9aa4b2;font-size:13px">${label}</td>` : ""}
      </tr>
    </table>`;
}

export const EMAIL_BUTTON = `display:inline-block;background:${GREEN};color:#06140c;padding:10px 24px;border-radius:6px;text-decoration:none;font-weight:700;font-size:14px`;
