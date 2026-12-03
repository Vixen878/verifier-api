<?php

function telebirrCurlFailureOutcome(int $errorNo): string {
    if ($errorNo === 28) {
        return 'upstream_timeout';
    }
    if (in_array($errorNo, [6, 7], true)) {
        return 'upstream_connection_error';
    }
    if (in_array($errorNo, [35, 51, 58, 59, 60, 64, 66, 77, 82, 83], true)) {
        return 'upstream_tls_error';
    }
    return 'upstream_error';
}

function telebirrHttpReceiptOutcome(array $fetch, string $receiptUrl, ?DOMXPath $xpath, array $data = []): ?string {
    // A parsed receipt keeps the exact legacy envelope, with no extra field.
    if (($data['receiptNo'] ?? '') !== '' &&
        ($data['payerName'] ?? '') !== '' &&
        ($data['transactionStatus'] ?? '') !== '') {
        return null;
    }

    if ($fetch['status'] < 200 || $fetch['status'] >= 300) {
        return 'upstream_http_error';
    }

    $mediaType = strtolower(trim(explode(';', $fetch['content_type'], 2)[0]));
    if ($mediaType !== 'text/html' || $fetch['effective_url'] !== $receiptUrl) {
        return 'unexpected_response';
    }

    if ($xpath === null) {
        // Classify short pages without sending them through the legacy receipt parser.
        $html = $fetch['html'] ?? '';
        if (!is_string($html) || $html === '') {
            return 'unexpected_response';
        }
        $dom = new DOMDocument();
        if (!$dom->loadHTML('<?xml encoding="utf-8" ?>' . $html, LIBXML_NONET | LIBXML_NOERROR | LIBXML_NOWARNING)) {
            return 'unexpected_response';
        }
        $xpath = new DOMXPath($dom);
    }

    // Require the standalone rejection body, not a substring in a receipt or error page.
    $nodes = $xpath->query('/html/body//text()[not(ancestor::script or ancestor::style or ancestor::noscript or ancestor::template)]');
    $parts = [];
    if ($nodes !== false) {
        foreach ($nodes as $node) {
            $parts[] = $node->nodeValue;
        }
    }
    $text = preg_replace('/[\s\p{Z}]+/u', ' ', implode(' ', $parts));
    return trim($text ?? '') === 'This request is not correct'
        ? 'upstream_rejected'
        : 'unexpected_response';
}
