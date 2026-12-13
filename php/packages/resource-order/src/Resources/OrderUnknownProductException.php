<?php

declare(strict_types=1);

namespace Molecule\Resources;

use RuntimeException;

/**
 * Thrown when a configured product catalog does not contain a referenced product.
 */
final class OrderUnknownProductException extends RuntimeException {}
