function onFormSubmit(e) {
  const props = PropertiesService.getScriptProperties();
  const webhookUrl = props.getProperty('WEBHOOK_URL');
  const sharedSecret = props.getProperty('SHARED_SECRET');

  if (!webhookUrl || !sharedSecret) {
    throw new Error('Missing WEBHOOK_URL or SHARED_SECRET in Script Properties.');
  }

  const response = e.response;
  const answers = {};
  const itemResponses = response.getItemResponses();

  for (var i = 0; i < itemResponses.length; i++) {
    var itemResponse = itemResponses[i];
    var title = itemResponse.getItem().getTitle();
    answers[title] = itemResponse.getResponse();
  }

  const payload = {
    responseId: response.getId(),
    token: answers['Registration token'] || '',
    submittedAt: response.getTimestamp().toISOString(),
    answers: answers
  };

  const rawBody = JSON.stringify(payload);
  const signatureBytes = Utilities.computeHmacSignature(
    Utilities.MacAlgorithm.HMAC_SHA_256,
    rawBody,
    sharedSecret,
    Utilities.Charset.UTF_8
  );
  const signature = Utilities.base64Encode(signatureBytes);

  const result = UrlFetchApp.fetch(webhookUrl, {
    method: 'post',
    contentType: 'application/json',
    payload: rawBody,
    headers: {
      'x-bgmi-signature': signature
    },
    muteHttpExceptions: true
  });

  const code = result.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error('Webhook failed (' + code + '): ' + result.getContentText());
  }
}
