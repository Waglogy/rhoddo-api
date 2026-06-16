// Fast2SMS DLT route sender.
// https://docs.fast2sms.com/?javascript#dlt
//
// Expects a DLT-approved template where the OTP is a single variable, e.g.
//   "Your Rhoddo OTP is {#var#}. Valid 5 minutes. Do not share. - RHODDO"
// We pass the 6-digit code as variables_values.

type DltSendInput = {
  phone: string; // 10-digit Indian number, no +91
  code: string;  // OTP code, already generated
};

export async function sendOtpViaFast2Sms({ phone, code }: DltSendInput): Promise<void> {
  const apiKey = process.env.FAST2SMS_API_KEY;
  const senderId = process.env.FAST2SMS_SENDER_ID;
  const templateId = process.env.FAST2SMS_DLT_TEMPLATE_ID;
  const entityId = process.env.FAST2SMS_ENTITY_ID;

  if (!apiKey || !senderId || !templateId || !entityId) {
    // In dev, skip the network call and log the code so you can still test.
    if (process.env.NODE_ENV !== 'production') {
      console.log(
        `[fast2sms:dev] would send OTP ${code} to ${phone} (missing API_KEY / SENDER_ID / DLT_TEMPLATE_ID / ENTITY_ID)`
      );
      return;
    }
    throw new Error('Fast2SMS env not configured');
  }

  const url = new URL('https://www.fast2sms.com/dev/bulkV2');
  url.searchParams.set('authorization', apiKey);
  url.searchParams.set('route', 'dlt');
  url.searchParams.set('sender_id', senderId);
  url.searchParams.set('message', templateId);
  url.searchParams.set('variables_values', code);
  url.searchParams.set('flash', '0');
  url.searchParams.set('numbers', phone);
  url.searchParams.set('entity_id', entityId);

  const res = await fetch(url.toString(), { method: 'GET' });
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    // non-JSON response — keep raw text for the error
  }

  if (!res.ok || (data && data.return === false)) {
    const msg = data?.message
      ? Array.isArray(data.message)
        ? data.message.join('; ')
        : String(data.message)
      : text || `HTTP ${res.status}`;
    throw new Error(`Fast2SMS send failed: ${msg}`);
  }
}
