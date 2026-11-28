import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for el. */
export const el: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Παύση',
  'audioRecorder.resume': 'Συνέχιση',
  'audioRecorder.statusPaused': 'Σε παύση',
  'audioRecorder.unsupported': 'Η εγγραφή ήχου δεν υποστηρίζεται σε αυτό το πρόγραμμα περιήγησης',
  'audioRecorder.unsupportedDevice': 'Η εγγραφή ήχου δεν υποστηρίζεται σε αυτή τη συσκευή',
  'audioRecorder.missingProvider':
    'Ρυθμίστε την εγγραφή ήχου στο setupProviders(). Εισαγάγετε provider από {{bond}} και καλέστε setProvider(provider) από {{core}} στο setupProviders().',
  'audioRecorder.error': 'Η εγγραφή απέτυχε. Δοκιμάστε ξανά.',
  'audioRecorder.permissionDenied':
    'Δεν επιτράπηκε η πρόσβαση στο μικρόφωνο. Επιτρέψτε την πρόσβαση και δοκιμάστε ξανά.',
  'audioRecorder.stop': 'Στάση',
  'audioRecorder.elapsed': 'Παρέλθει {{time}}',
  'audioRecorder.statusProcessed': 'Εγγεγραμμένος',
  'audioRecorder.statusError': 'Σφάλμα',
  'audioRecorder.statusIdle': 'Έτοιμο για εγγραφή',
  'audioRecorder.group': 'Ηχογράφηση',
  'audioRecorder.record': 'Ρεκόρ',
  'audioRecorder.statusRecording': 'Εγγραφή',
}
