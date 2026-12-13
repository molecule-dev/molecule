<?php

declare(strict_types=1);

use Illuminate\Http\Request;

(require dirname(__DIR__).'/bootstrap/app.php')->handleRequest(Request::capture());
