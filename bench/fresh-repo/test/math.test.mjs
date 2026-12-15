import { test } from "node:test";
import assert from "node:assert/strict";
import { abs, add, clamp, countDigit, cube, digitCount, digitalRoot, digitMax, digitMean, digitMin, digitRange, digitProduct, digitSquareSum, digitsNonDecreasing, digitsNonIncreasing, digitSum, evenDigitCount, evenDigitSum, factorial, fibonacci, gcd, isEven, isOdd, isPalindromeNumber, isPerfectSquare, isPowerOfTwo, isPrime, lcm, leadingDigit, lerp, max, mean, median, min, multiply, nonZeroDigitCount, oddDigitCount, oddDigitSum, product, range, reverseDigits, sign, square, subtract, sum, trailingZeroCount, triangular, uniqueDigitCount } from "../src/math.mjs";

test("add", () => {
  assert.equal(add(2, 3), 5);
});

test("multiply", () => {
  assert.equal(multiply(3, 4), 12);
  assert.equal(multiply(-2, 5), -10);
  assert.equal(multiply(7, 0), 0);
});

test("subtract", () => {
  assert.equal(subtract(10, 4), 6);
  assert.equal(subtract(4, 10), -6);
  assert.equal(subtract(-3, -3), 0);
});

test("clamp", () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(-3, 0, 10), 0);
  assert.equal(clamp(42, 0, 10), 10);
  assert.equal(clamp(7, 7, 7), 7);
  assert.throws(() => clamp(1, 10, 0), RangeError);
});

test("mean", () => {
  assert.equal(mean([2, 4, 6]), 4);
  assert.equal(mean([5]), 5);
  assert.equal(mean([-1, 1]), 0);
  assert.equal(mean([1, 2]), 1.5);
  assert.throws(() => mean([]), (err) => err instanceof RangeError && err.message.includes("empty"));
});

test("mean: exact values and message", () => {
  assert.equal(mean([2, 4, 9]), 5);
  assert.equal(mean([7]), 7);
  assert.equal(mean([-3, 3]), 0);
  assert.throws(() => mean([]), { name: "RangeError", message: "mean: values must not be empty" });
});

test("sum", () => {
  assert.equal(sum([1, 2, 3]), 6);
  assert.equal(sum([]), 0);
  assert.equal(sum([-4, 4]), 0);
  assert.equal(sum([2.5, 2.5]), 5);
});

test("square", () => {
  assert.equal(square(3), 9);
  assert.equal(square(-4), 16);
  assert.equal(square(0), 0);
  assert.equal(square(1.5), 2.25);
});

test("median", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
  const input = [3, 1, 2];
  median(input);
  assert.deepEqual(input, [3, 1, 2]);
  assert.throws(() => median([]), RangeError);
  assert.throws(() => median([]), (err) => err.message.includes("empty"));
});

test("max", () => {
  assert.equal(max([3, 9, 2]), 9);
  assert.equal(max([-5, -1, -9]), -1);
  assert.equal(max([4]), 4);
  assert.throws(() => max([]), RangeError);
  assert.throws(() => max([]), (err) => err.message.includes("empty"));
});

test("min", () => {
  assert.equal(min([3, 9, 2]), 2);
  assert.equal(min([-5, -1, -9]), -9);
  assert.equal(min([4]), 4);
  assert.throws(() => min([]), RangeError);
  assert.throws(() => min([]), (err) => err.message.includes("empty"));
});

test("range", () => {
  assert.equal(range([3, 9, 2]), 7);
  assert.equal(range([5]), 0);
  assert.equal(range([-4, 2]), 6);
  assert.throws(() => range([]), { name: "RangeError", message: "range: values must not be empty" });
});

test("product", () => {
  assert.equal(product([2, 3, 4]), 24);
  assert.equal(product([-2, 5]), -10);
  assert.equal(product([7]), 7);
  assert.equal(product([]), 1);
});

test("abs", () => {
  assert.equal(abs(5), 5);
  assert.equal(abs(-5), 5);
  assert.equal(abs(0), 0);
  assert.equal(abs(-2.5), 2.5);
});

test("sign", () => {
  assert.equal(sign(7), 1);
  assert.equal(sign(-3), -1);
  assert.equal(sign(0), 0);
  assert.equal(sign(0.5), 1);
  assert.ok(Number.isNaN(sign(NaN)));
  assert.ok(Number.isNaN(sign(undefined)));
});

test("lerp", () => {
  assert.equal(lerp(0, 10, 0.5), 5);
  assert.equal(lerp(2, 4, 0), 2);
  assert.equal(lerp(2, 4, 1), 4);
  assert.equal(lerp(10, 0, 0.25), 7.5);
});

test("cube", () => {
  assert.equal(cube(3), 27);
  assert.equal(cube(-2), -8);
  assert.equal(cube(0), 0);
  assert.equal(cube(0.5), 0.125);
});

test("isEven", () => {
  assert.equal(isEven(4), true);
  assert.equal(isEven(7), false);
  assert.equal(isEven(0), true);
  assert.equal(isEven(-2), true);
  assert.equal(isEven(-3), false);
});

test("isOdd", () => {
  assert.equal(isOdd(3), true);
  assert.equal(isOdd(-3), true);
  assert.equal(isOdd(1), true);
  assert.equal(isOdd(4), false);
  assert.equal(isOdd(0), false);
  assert.equal(isOdd(-2), false);
  assert.equal(isOdd(2.5), false);
  assert.equal(isOdd(NaN), false);
});

test("factorial", () => {
  assert.equal(factorial(0), 1);
  assert.equal(factorial(1), 1);
  assert.equal(factorial(5), 120);
  assert.equal(factorial(10), 3628800);
  assert.throws(() => factorial(-1), RangeError);
  assert.throws(() => factorial(2.5), RangeError);
});

test("gcd", () => {
  assert.equal(gcd(12, 18), 6);
  assert.equal(gcd(7, 5), 1);
  assert.equal(gcd(0, 9), 9);
  assert.equal(gcd(-12, 18), 6);
  assert.equal(gcd(0, 0), 0);
});

test("lcm", () => {
  assert.equal(lcm(4, 6), 12);
  assert.equal(lcm(-4, 6), 12);
  assert.equal(lcm(4, -6), 12);
  assert.equal(lcm(0, 5), 0);
  assert.equal(lcm(5, 0), 0);
  assert.equal(lcm(7, 1), 7);
  assert.throws(() => lcm(2.5, 4), RangeError);
  assert.throws(() => lcm(4, 2.5), RangeError);
});

test("isPrime", () => {
  assert.equal(isPrime(2), true);
  assert.equal(isPrime(13), true);
  assert.equal(isPrime(97), true);
  assert.equal(isPrime(1), false);
  assert.equal(isPrime(0), false);
  assert.equal(isPrime(-7), false);
  assert.equal(isPrime(91), false);
  assert.throws(() => isPrime(2.5), { name: "TypeError", message: "isPrime: n must be an integer" });
});

test("digitSum", () => {
  assert.equal(digitSum(0), 0);
  assert.equal(digitSum(7), 7);
  assert.equal(digitSum(1234), 10);
  assert.equal(digitSum(-56), 11);
  assert.equal(digitSum(42), 6);
  assert.equal(digitSum(-1000), 1);
  assert.equal(digitSum(123456789), 45);
  assert.throws(() => digitSum(1.5), RangeError);
  assert.throws(() => digitSum(1.5), { name: "RangeError", message: "digitSum: n must be an integer" });
});

test("fibonacci", () => {
  assert.equal(fibonacci(0), 0);
  assert.equal(fibonacci(1), 1);
  assert.equal(fibonacci(2), 1);
  assert.equal(fibonacci(10), 55);
  assert.equal(fibonacci(20), 6765);
  assert.throws(() => fibonacci(-1), { name: "RangeError", message: "fibonacci: n must be a non-negative integer" });
  assert.throws(() => fibonacci(2.5), { name: "RangeError", message: "fibonacci: n must be a non-negative integer" });
});

test("triangular", () => {
  assert.equal(triangular(0), 0);
  assert.equal(triangular(1), 1);
  assert.equal(triangular(4), 10);
  assert.equal(triangular(10), 55);
  assert.throws(() => triangular(-1), { name: "RangeError", message: "triangular: n must be a non-negative integer" });
  assert.throws(() => triangular(2.5), { name: "RangeError", message: "triangular: n must be a non-negative integer" });
});

test("isPerfectSquare", () => {
  assert.equal(isPerfectSquare(0), true);
  assert.equal(isPerfectSquare(1), true);
  assert.equal(isPerfectSquare(16), true);
  assert.equal(isPerfectSquare(144), true);
  assert.equal(isPerfectSquare(2), false);
  assert.equal(isPerfectSquare(15), false);
  assert.equal(isPerfectSquare(-4), false);
  assert.throws(() => isPerfectSquare(2.5), { name: "RangeError", message: "isPerfectSquare: n must be an integer" });
});

test("isPowerOfTwo", () => {
  assert.equal(isPowerOfTwo(1), true);
  assert.equal(isPowerOfTwo(2), true);
  assert.equal(isPowerOfTwo(64), true);
  assert.equal(isPowerOfTwo(1024), true);
  assert.equal(isPowerOfTwo(2 ** 40), true);
  assert.equal(isPowerOfTwo(0), false);
  assert.equal(isPowerOfTwo(3), false);
  assert.equal(isPowerOfTwo(12), false);
  assert.equal(isPowerOfTwo(-8), false);
  assert.equal(isPowerOfTwo(2 ** 40 + 2), false);
  assert.throws(() => isPowerOfTwo(1.5), { name: "RangeError", message: "isPowerOfTwo: n must be an integer" });
});

test("digitCount", () => {
  assert.equal(digitCount(0), 1);
  assert.equal(digitCount(7), 1);
  assert.equal(digitCount(42), 2);
  assert.equal(digitCount(-1000), 4);
  assert.equal(digitCount(123456789), 9);
  assert.equal(digitCount(-7), 1);
  assert.throws(() => digitCount(1.5), { name: "RangeError", message: "digitCount: n must be an integer" });
});

test("reverseDigits", () => {
  assert.equal(reverseDigits(0), 0);
  assert.equal(reverseDigits(7), 7);
  assert.equal(reverseDigits(120), 21);
  assert.equal(reverseDigits(-345), -543);
  assert.equal(reverseDigits(123456789), 987654321);
  assert.throws(() => reverseDigits(1.5), { name: "RangeError", message: "reverseDigits: n must be an integer" });
});

test("digitProduct", () => {
  assert.equal(digitProduct(0), 0);
  assert.equal(digitProduct(7), 7);
  assert.equal(digitProduct(42), 8);
  assert.equal(digitProduct(-123), 6);
  assert.equal(digitProduct(1111), 1);
  assert.throws(() => digitProduct(1.5), { name: "RangeError", message: "digitProduct: n must be an integer" });
});

test("digitMax", () => {
  assert.equal(digitMax(0), 0);
  assert.equal(digitMax(7), 7);
  assert.equal(digitMax(42), 4);
  assert.equal(digitMax(-1923), 9);
  assert.equal(digitMax(1111), 1);
  assert.throws(() => digitMax(1.5), { name: "RangeError", message: "digitMax: n must be an integer" });
});

test("digitMin", () => {
  assert.equal(digitMin(0), 0);
  assert.equal(digitMin(7), 7);
  assert.equal(digitMin(42), 2);
  assert.equal(digitMin(-1923), 1);
  assert.equal(digitMin(1111), 1);
  assert.throws(() => digitMin(1.5), { name: "RangeError", message: "digitMin: n must be an integer" });
});

test("digitRange", () => {
  assert.equal(digitRange(0), 0);
  assert.equal(digitRange(7), 0);
  assert.equal(digitRange(42), 2);
  assert.equal(digitRange(-1923), 8);
  assert.equal(digitRange(1111), 0);
  assert.throws(() => digitRange(1.5), { name: "RangeError", message: "digitRange: n must be an integer" });
});

test("isPalindromeNumber", () => {
  assert.equal(isPalindromeNumber(0), true);
  assert.equal(isPalindromeNumber(7), true);
  assert.equal(isPalindromeNumber(121), true);
  assert.equal(isPalindromeNumber(-1221), true);
  assert.equal(isPalindromeNumber(42), false);
  assert.equal(isPalindromeNumber(1231), false);
  assert.throws(() => isPalindromeNumber(1.5), { name: "RangeError", message: "isPalindromeNumber: n must be an integer" });
});

test("digitMean", () => {
  assert.equal(digitMean(0), 0);
  assert.equal(digitMean(7), 7);
  assert.equal(digitMean(42), 3);
  assert.equal(digitMean(-123), 2);
  assert.equal(digitMean(19), 5);
  assert.throws(() => digitMean(1.5), { name: "RangeError", message: "digitMean: n must be an integer" });
});

test("digitSquareSum", () => {
  assert.equal(digitSquareSum(0), 0);
  assert.equal(digitSquareSum(7), 49);
  assert.equal(digitSquareSum(12), 5);
  assert.equal(digitSquareSum(-34), 25);
  assert.equal(digitSquareSum(999), 243);
  assert.throws(() => digitSquareSum(1.5), { name: "RangeError", message: "digitSquareSum: n must be an integer" });
});

test("evenDigitCount", () => {
  assert.equal(evenDigitCount(0), 1);
  assert.equal(evenDigitCount(7), 0);
  assert.equal(evenDigitCount(2468), 4);
  assert.equal(evenDigitCount(-1203), 2);
  assert.equal(evenDigitCount(135), 0);
  assert.throws(() => evenDigitCount(1.5), { name: "RangeError", message: "evenDigitCount: n must be an integer" });
});

test("evenDigitCount: issue #133 acceptance values", () => {
  assert.equal(evenDigitCount(2468), 4);
  assert.equal(evenDigitCount(1357), 0);
  assert.equal(evenDigitCount(0), 1);
  assert.equal(evenDigitCount(-204), 3);
  assert.throws(() => evenDigitCount(2.5), { name: "RangeError", message: "evenDigitCount: n must be an integer" });
  assert.throws(() => oddDigitCount(2.5), RangeError);
});

test("oddDigitCount", () => {
  assert.equal(oddDigitCount(0), 0);
  assert.equal(oddDigitCount(7), 1);
  assert.equal(oddDigitCount(2468), 0);
  assert.equal(oddDigitCount(-1203), 2);
  assert.equal(oddDigitCount(135), 3);
  assert.throws(() => oddDigitCount(1.5), { name: "RangeError", message: "oddDigitCount: n must be an integer" });
});

test("oddDigitSum", () => {
  assert.equal(oddDigitSum(0), 0);
  assert.equal(oddDigitSum(7), 7);
  assert.equal(oddDigitSum(2468), 0);
  assert.equal(oddDigitSum(-1203), 4);
  assert.equal(oddDigitSum(135), 9);
  assert.throws(() => oddDigitSum(1.5), { name: "RangeError", message: "oddDigitSum: n must be an integer" });
});

test("evenDigitSum", () => {
  assert.equal(evenDigitSum(2468), 20);
  assert.equal(evenDigitSum(1357), 0);
  assert.equal(evenDigitSum(0), 0);
  assert.equal(evenDigitSum(-204), 6);
  assert.throws(() => evenDigitSum(2.5), { name: "RangeError", message: "evenDigitSum: n must be an integer" });
});

test("countDigit: issue #139 acceptance values", () => {
  assert.equal(countDigit(1223, 2), 2);
  assert.equal(countDigit(123, 9), 0);
  assert.equal(countDigit(0, 0), 1);
  assert.equal(countDigit(-505, 5), 2);
});

test("countDigit: bad input throws RangeError", () => {
  const nMessage = { name: "RangeError", message: "countDigit: n must be an integer" };
  const dMessage = { name: "RangeError", message: "countDigit: d must be an integer from 0 to 9" };
  assert.throws(() => countDigit(1.5, 1), nMessage);
  assert.throws(() => countDigit(NaN, 1), nMessage);
  assert.throws(() => countDigit(123, -1), dMessage);
  assert.throws(() => countDigit(123, 10), dMessage);
  assert.throws(() => countDigit(123, 2.5), dMessage);
});

test("uniqueDigitCount: issue #142 acceptance values", () => {
  assert.equal(uniqueDigitCount(112233), 3);
  assert.equal(uniqueDigitCount(0), 1);
  assert.equal(uniqueDigitCount(9876543210), 10);
  assert.equal(uniqueDigitCount(-707), 2);
});

test("uniqueDigitCount: non-integer throws RangeError", () => {
  const expected = { name: "RangeError", message: "uniqueDigitCount: n must be an integer" };
  assert.throws(() => uniqueDigitCount(1.5), expected);
  assert.throws(() => uniqueDigitCount(NaN), expected);
});

test("digitalRoot: issue #145 acceptance values", () => {
  assert.equal(digitalRoot(0), 0);
  assert.equal(digitalRoot(9), 9);
  assert.equal(digitalRoot(38), 2);
  assert.equal(digitalRoot(-493193), 2);
});

test("digitalRoot: non-integer throws RangeError", () => {
  const expected = { name: "RangeError", message: "digitalRoot: n must be an integer" };
  assert.throws(() => digitalRoot(1.5), expected);
  assert.throws(() => digitalRoot(NaN), expected);
});

test("trailingZeroCount: issue #154 acceptance values", () => {
  assert.equal(trailingZeroCount(0), 1);
  assert.equal(trailingZeroCount(7), 0);
  assert.equal(trailingZeroCount(1200), 2);
  assert.equal(trailingZeroCount(-5000), 3);
});

test("trailingZeroCount: non-integer throws RangeError", () => {
  const expected = { name: "RangeError", message: "trailingZeroCount: n must be an integer" };
  assert.throws(() => trailingZeroCount(1.5), expected);
  assert.throws(() => trailingZeroCount(NaN), expected);
});

test("nonZeroDigitCount: issue #157 acceptance values", () => {
  assert.equal(nonZeroDigitCount(1203), 3);
  assert.equal(nonZeroDigitCount(0), 0);
  assert.equal(nonZeroDigitCount(1000), 1);
  assert.equal(nonZeroDigitCount(-405), 2);
});

test("nonZeroDigitCount: non-integer throws RangeError", () => {
  const expected = { name: "RangeError", message: "nonZeroDigitCount: n must be an integer" };
  assert.throws(() => nonZeroDigitCount(1.5), expected);
  assert.throws(() => nonZeroDigitCount(NaN), expected);
});

test("leadingDigit: issue #159 acceptance values", () => {
  assert.equal(leadingDigit(0), 0);
  assert.equal(leadingDigit(7), 7);
  assert.equal(leadingDigit(-4096), 4);
  assert.equal(leadingDigit(90210), 9);
});

test("leadingDigit: non-integer throws RangeError", () => {
  const expected = { name: "RangeError", message: "leadingDigit: n must be an integer" };
  assert.throws(() => leadingDigit(1.5), expected);
  assert.throws(() => leadingDigit(NaN), expected);
});

test("digitsNonDecreasing: issue #162 acceptance values", () => {
  assert.equal(digitsNonDecreasing(1234), true);
  assert.equal(digitsNonDecreasing(1223), true);
  assert.equal(digitsNonDecreasing(321), false);
  assert.equal(digitsNonDecreasing(0), true);
  assert.equal(digitsNonDecreasing(-135), true);
});

test("digitsNonDecreasing: non-integer throws RangeError", () => {
  const expected = { name: "RangeError", message: "digitsNonDecreasing: n must be an integer" };
  assert.throws(() => digitsNonDecreasing(1.5), expected);
  assert.throws(() => digitsNonDecreasing(NaN), expected);
});

test("digitsNonIncreasing: issue #165 acceptance values", () => {
  assert.equal(digitsNonIncreasing(4321), true);
  assert.equal(digitsNonIncreasing(3221), true);
  assert.equal(digitsNonIncreasing(123), false);
  assert.equal(digitsNonIncreasing(0), true);
  assert.equal(digitsNonIncreasing(-531), true);
});

test("digitsNonIncreasing: non-integer throws RangeError", () => {
  const expected = { name: "RangeError", message: "digitsNonIncreasing: n must be an integer" };
  assert.throws(() => digitsNonIncreasing(1.5), expected);
  assert.throws(() => digitsNonIncreasing(NaN), expected);
});
