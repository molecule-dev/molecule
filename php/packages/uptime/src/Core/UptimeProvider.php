<?php

declare(strict_types=1);

namespace Molecule\Core;

/**
 * @phpstan-type UptimeTlsInfo array{subject?:string,issuer?:string,validTo:string,daysRemaining:int}
 * @phpstan-type UptimeProbeSpec array{url:string,method?:'GET'|'HEAD',timeoutMs?:int,expectStatus?:int,expectText?:string,degradedLatencyMs?:int}
 * @phpstan-type UptimeProbeResult array{status:'operational'|'degraded'|'down',checkedAt:string,url:string,method?:'GET'|'HEAD',finalUrl?:string,redirects?:int,httpStatus?:int,latencyMs?:int,tls?:UptimeTlsInfo,headers?:array<string,string>,bodyBytesRead?:int,expectTextMatched?:bool,message?:string}
 */
interface UptimeProvider
{
    /**
     * @param  array<string,mixed>  $spec
     * @return UptimeProbeResult
     */
    public function probe(array $spec): array;
}
