import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Bengali. */
export const bn: MarkdownTranslations = {
  'markdown.components.invalid':
    'components-এ এমন একটি এন্ট্রি আছে যা React কম্পোনেন্ট বা এলিমেন্টের নাম নয়।',
  'markdown.components.unsupported':
    'marked প্রোভাইডার components ব্যবহার করতে পারে না, কারণ এটি HTML স্ট্রিং ফেরত দেয়। অ্যাট্রিবিউট যোগ করতে elementAttributes ব্যবহার করুন।',
  'markdown.elementAttributes.invalidName':
    '"{{name}}" কোনো অ্যাট্রিবিউট নাম নয় (<{{element}}>-এ)',
  'markdown.elementAttributes.refused':
    'elementAttributes <{{element}}>-এ "{{name}}" সেট করতে পারে না: এটি রেন্ডারারের মালিকানাধীন',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes <{{element}}> নাম দেয়, যা markdown তৈরি করে না',
  'markdown.footnotes.backToReference': 'রেফারেন্স {{reference}}-এ ফিরে যান',
  'markdown.footnotes.label': 'পাদটীকা',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes অবশ্যই একটি রেকর্ড, ম্যাপ, বা রিজলভার ফাংশন হতে হবে।',
  'markdown.pieceAttributes.invalidMap':
    '"{{pieceId}}" পিসটির জন্য pieceAttributes অবশ্যই HTML অ্যাট্রিবিউটের একটি অবজেক্ট ম্যাপ হতে হবে।',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" একটি বৈধ অ্যাট্রিবিউটের নাম নয় ( "{{pieceId}}" পিসটির ক্ষেত্রে)।',
  'markdown.pieceAttributes.invalidValue':
    '"{{name}}" পিসের "{{pieceId}}" এর জন্য pieceAttributes এর মান অবশ্যই একটি স্ট্রিং, বুলিয়ান বা সসীম সংখ্যা হতে হবে।',
  'markdown.pieceAttributes.refused':
    'pieceAttributes "{{name}}" "{{pieceId}}" সেট করতে পারছে না: রেন্ডারার এটি প্রত্যাখ্যান করছে।',
}
