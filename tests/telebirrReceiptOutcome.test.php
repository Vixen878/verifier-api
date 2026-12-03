<?php

require_once __DIR__ . '/../telebirrReceiptOutcome.php';

function expectOutcome($expected, $actual, string $case): void {
    if ($actual !== $expected) {
        throw new RuntimeException($case . ': expected ' . var_export($expected, true) .
            ', got ' . var_export($actual, true));
    }
}

function parsePage(string $html): DOMXPath {
    $dom = new DOMDocument();
    $dom->loadHTML($html);
    return new DOMXPath($dom);
}

$receiptUrl = 'https://transactioninfo.ethiotelecom.et/receipt/SYNTHETIC';
$http = ['status' => 200, 'effective_url' => $receiptUrl, 'content_type' => 'text/html; charset=UTF-8'];
$rejection = parsePage('<html><head><title>Receipt</title></head><body><p>This request is not correct</p></body></html>');
$unexpected = parsePage('<html><body>Maintenance. This request is not correct</body></html>');
$script = parsePage('<html><body><script>const text = "This request is not correct";</script></body></html>');
$receipt = ['receiptNo' => 'SYNTHETIC', 'payerName' => 'Test', 'transactionStatus' => 'Completed'];

expectOutcome(null, telebirrHttpReceiptOutcome($http, $receiptUrl, $rejection, $receipt), 'Valid receipt keeps legacy envelope');
expectOutcome('upstream_rejected', telebirrHttpReceiptOutcome($http, $receiptUrl, $rejection), 'Standalone rejection');
expectOutcome('upstream_rejected', telebirrHttpReceiptOutcome(['html' => '<p>This request is not correct</p>'] + $http, $receiptUrl, null), 'Short rejection page');
expectOutcome('unexpected_response', telebirrHttpReceiptOutcome($http, $receiptUrl, null), 'Empty response');
expectOutcome('unexpected_response', telebirrHttpReceiptOutcome($http, $receiptUrl, $unexpected), 'Unexpected page containing the phrase');
expectOutcome('unexpected_response', telebirrHttpReceiptOutcome($http, $receiptUrl, $script), 'Phrase in script only');
expectOutcome('upstream_http_error', telebirrHttpReceiptOutcome(['status' => 503] + $http, $receiptUrl, $rejection), '5xx containing the phrase');
expectOutcome('upstream_http_error', telebirrHttpReceiptOutcome(['status' => 404] + $http, $receiptUrl, null), 'Empty upstream 404');
expectOutcome('unexpected_response', telebirrHttpReceiptOutcome(['effective_url' => 'https://other.example.test/receipt'] + $http, $receiptUrl, $rejection), 'Redirected response');
expectOutcome('unexpected_response', telebirrHttpReceiptOutcome(['content_type' => 'application/json'] + $http, $receiptUrl, $rejection), 'Unexpected content type');
expectOutcome('upstream_connection_error', telebirrCurlFailureOutcome(6), 'DNS failure');
expectOutcome('upstream_connection_error', telebirrCurlFailureOutcome(7), 'Connection failure');
expectOutcome('upstream_tls_error', telebirrCurlFailureOutcome(60), 'Certificate failure');
expectOutcome('upstream_timeout', telebirrCurlFailureOutcome(28), 'Timeout');
expectOutcome('upstream_error', telebirrCurlFailureOutcome(55), 'Other cURL failure');

echo "15 PHP Telebirr receipt outcome assertions passed.\n";
