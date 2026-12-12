<?php

declare(strict_types=1);

namespace Molecule\Providers;

use BaconQrCode\Common\ErrorCorrectionLevel;
use BaconQrCode\Encoder\Encoder;
use Closure;
use RuntimeException;

final readonly class Totp
{
    private const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

    /** @param (Closure():int)|null $clock */
    public function __construct(private ?Closure $clock = null) {}

    public function generateSecret(): string
    {
        $secret = '';
        foreach (str_split(random_bytes(32)) as $byte) {
            $secret .= self::ALPHABET[ord($byte) & 31];
        }

        return $secret;
    }

    private function decode(#[\SensitiveParameter] string $secret): string
    {
        $fail = static fn (string $why) => new RuntimeException("Stored 2FA secret $why — the record is corrupted; re-run setup.");
        if ($secret === '') {
            throw $fail('is missing');
        }
        $raw = '';
        $buffer = 0;
        $bits = 0;
        foreach (str_split(strtoupper(rtrim($secret, '='))) as $digit) {
            $value = strpos(self::ALPHABET, $digit);
            if ($value === false) {
                throw $fail('is not valid base32');
            }
            $buffer = ($buffer << 5) | $value;
            $bits += 5;
            if ($bits >= 8) {
                $bits -= 8;
                $raw .= chr($buffer >> $bits);
                $buffer &= (1 << $bits) - 1;
            }
        }
        if ($bits >= 5 || $buffer !== 0) {
            throw $fail('is not valid base32');
        }
        if (strlen($raw) < 10) {
            throw $fail('is too short (minimum 10 bytes / 16 base32 characters)');
        }
        if (strlen($raw) > 64) {
            throw $fail('exceeds the maximum supported length');
        }

        return $raw;
    }

    /** @param array{secret:string,token:mixed,afterTimeStep?:int|null,epochTolerance?:array{int,int}} $params
     * @return array{valid:bool,timeStep?:int,reason?:string} */
    public function verify(#[\SensitiveParameter] array $params): array
    {
        $token = is_string($params['token']) ? preg_replace('/[\s\x{feff}]+/u', '', $params['token']) : '';
        if (! preg_match('/^[0-9]{6}$/D', $token ?? '')) {
            return ['valid' => false, 'reason' => 'format'];
        }
        $key = $this->decode($params['secret']);
        [$past,$future] = $params['epochTolerance'] ?? [60, 30];
        $cursor = $params['afterTimeStep'] ?? -1;
        $now = $this->clock ? ($this->clock)() : time();
        $replay = false;
        for ($step = intdiv($now - $past, 30); $step <= intdiv($now + $future, 30); $step++) {
            $mac = hash_hmac('sha1', pack('J', $step), $key, true);
            $offset = ord($mac[19]) & 15;
            $truncated = unpack('Nvalue', $mac, $offset);
            if ($truncated === false) {
                throw new RuntimeException('Invalid OTP digest.');
            }
            $code = ($truncated['value'] & 0x7FFFFFFF) % 1000000;
            if (hash_equals(sprintf('%06d', $code), $token)) {
                if ($step > $cursor) {
                    return ['valid' => true, 'timeStep' => $step];
                }
                $replay = true;
            }
        }

        return $replay ? ['valid' => false, 'reason' => 'replay'] : ['valid' => false];
    }

    /** @param array{username:string,service:string,secret:string} $params
     * @return array{keyUrl:string,QRImageUrl:string} */
    public function getUrls(#[\SensitiveParameter] array $params): array
    {
        $label = strtr(rawurlencode($params['service'].':'.$params['username']), ['%3A' => ':', '%21' => '!', '%2A' => '*', '%27' => "'", '%28' => '(', '%29' => ')']);
        $keyUrl = 'otpauth://totp/'.$label.'?secret='.rawurlencode($params['secret']).'&issuer='.rawurlencode($params['service']);

        return ['keyUrl' => $keyUrl, 'QRImageUrl' => 'data:image/png;base64,'.base64_encode($this->png($keyUrl))];
    }

    private function png(#[\SensitiveParameter] string $uri): string
    {
        $matrix = Encoder::encode($uri, ErrorCorrectionLevel::M())->getMatrix();
        $width = $matrix->getWidth();
        $size = 4 * ($width + 8);
        $pixels = '';
        for ($y = -4; $y < $width + 4; $y++) {
            $row = "\0";
            for ($x = -4; $x < $width + 4; $x++) {
                $dark = $x >= 0 && $y >= 0 && $x < $width && $y < $width && $matrix->get($x, $y);
                $row .= str_repeat($dark ? "\0" : "\xff", 4);
            }
            $pixels .= str_repeat($row, 4);
        }
        $chunk = static fn (string $type, string $data) => pack('N', strlen($data)).$type.$data.pack('N', crc32($type.$data));
        $compressed = gzcompress($pixels);
        if ($compressed === false) {
            throw new RuntimeException('Unable to encode QR image');
        }

        return "\x89PNG\r\n\x1a\n".$chunk('IHDR', pack('NNCCCCC', $size, $size, 8, 0, 0, 0, 0)).$chunk('IDAT', $compressed).$chunk('IEND', '');
    }
}
