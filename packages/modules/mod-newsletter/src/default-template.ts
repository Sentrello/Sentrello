/**
 * The template every instance starts with.
 *
 * An email is not a web page. Half the clients that will open this were
 * written against a word processor's rendering engine, so the layout is nested
 * tables with the widths on the elements, the styles inline, and no flexbox,
 * no grid and no external stylesheet anywhere. That is not old-fashioned; it
 * is the only thing that arrives looking the same in all of them.
 *
 * What it is built from, and why:
 *
 * - **560px, centred by a table.** `margin: 0 auto` on a div is ignored by
 *   several clients. A table with `align="center"` is not.
 * - **6.25% side padding**, so the gutters shrink with the screen instead of
 *   squeezing the text column to nothing on a phone.
 * - **A button made of a table**, not a styled anchor. A background colour on
 *   an `<a>` is dropped by the clients that matter most; a one-cell table with
 *   `bgcolor` survives everywhere, and the anchor inside it stays clickable.
 * - **A preheader** — the line the inbox shows beside the subject. Left out,
 *   the client picks the first text it finds, which is usually "View in
 *   browser".
 * - **`mso-table-lspace`/`rspace`**, which remove spacing one particular mail
 *   client adds around every table on its own initiative.
 *
 * The placeholders are ours: `{{ content }}` is where the campaign's own
 * message lands, and the rest are filled per recipient by `fill`.
 */
export const DEFAULT_TEMPLATE_NAME = "Standard campaign";

export const DEFAULT_TEMPLATE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>{{ subject }}</title>
    <style>
      /* Only what a media query can carry: the rest is inline, below. */
      body { margin: 0; padding: 0; width: 100% !important; }
      table { border-collapse: collapse; mso-table-lspace: 0; mso-table-rspace: 0; }
      img { border: 0; height: auto; line-height: 100%; outline: none; }
      a { color: #1d4ed8; }
      @media all and (min-width: 560px) {
        .container { border-radius: 8px; }
      }
    </style>
  </head>
  <body style="margin:0; padding:0; background-color:#f0f1f3;">
    <!-- The line the inbox prints next to the subject, and nowhere else. -->
    <div style="display:none; max-height:0; overflow:hidden; opacity:0;">
      {{ subject }}
    </div>

    <table width="100%" cellpadding="0" cellspacing="0" border="0"
           bgcolor="#f0f1f3" style="background-color:#f0f1f3;">
      <tr>
        <td align="center" style="padding:24px 0;">

          <table class="container" width="560" cellpadding="0" cellspacing="0"
                 border="0" align="center" bgcolor="#ffffff"
                 style="width:560px; max-width:560px; background-color:#ffffff;">

            <!-- Who it is from. -->
            <tr>
              <td align="center" style="padding:32px 6.25% 8px 6.25%;
                  font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;
                  font-size:20px; font-weight:bold; color:#333333;">
                {{ business }}
              </td>
            </tr>

            <!-- The campaign's own message. Everything else here is chrome. -->
            <tr>
              <td style="padding:16px 6.25% 24px 6.25%;
                  font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;
                  font-size:16px; line-height:26px; color:#000000;">
                {{ content }}
              </td>
            </tr>

            <!--
              A call to action, built as a table so its background colour
              survives the clients that drop one from an anchor. Change the
              two colours and the words; leave the shape alone.
            -->
            <tr>
              <td align="center" style="padding:0 6.25% 32px 6.25%;">
                <table cellpadding="0" cellspacing="0" border="0">
                  <tr>
                    <td align="center" bgcolor="#1d4ed8"
                        style="background-color:#1d4ed8; border-radius:4px;">
                      <a href="{{ archive_url }}"
                         style="display:inline-block; padding:12px 28px;
                         font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;
                         font-size:15px; font-weight:bold; color:#ffffff;
                         text-decoration:none;">Read it in your browser</a>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>

            <tr>
              <td style="padding:0 6.25%;">
                <table width="100%" cellpadding="0" cellspacing="0" border="0">
                  <tr><td height="1" bgcolor="#e4e4e7"
                          style="background-color:#e4e4e7; font-size:0;
                          line-height:0;">&nbsp;</td></tr>
                </table>
              </td>
            </tr>

            <!--
              #767676 on this footer's white, not #999999: that measured
              4.5:1, WCAG AA's floor for normal text — #999999 measured
              2.85:1. Darken further only if the background changes too.
            -->
            <tr>
              <td align="center" style="padding:20px 6.25% 32px 6.25%;
                  font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;
                  font-size:12px; line-height:20px; color:#767676;">
                You are receiving this because you subscribed to
                {{ business }}.<br>
                <a href="{{ preferences_url }}" style="color:#767676;">Choose
                what you hear about</a> &nbsp;·&nbsp;
                <a href="{{ unsubscribe_url }}" style="color:#767676;">Unsubscribe</a> &nbsp;·&nbsp;
                <a href="{{ privacy_url }}" style="color:#767676;">Your data</a>
              </td>
            </tr>

          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
