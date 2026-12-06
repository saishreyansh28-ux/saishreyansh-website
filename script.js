document.getElementById('year').textContent = new Date().getFullYear();

const form = document.getElementById('guestbook-form');
const messageField = document.getElementById('message');
const characterCount = document.getElementById('character-count');
const formStatus = document.getElementById('form-status');
const entries = document.getElementById('guestbook-entries');

function renderEntry(entry) {
  const article = document.createElement('article');
  article.className = 'guestbook-entry';

  const name = document.createElement('h3');
  name.textContent = entry.name;
  const message = document.createElement('p');
  message.textContent = entry.message;
  const date = document.createElement('time');
  date.dateTime = entry.createdAt;
  date.textContent = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(entry.createdAt));

  article.append(name, message, date);
  return article;
}

async function loadEntries() {
  try {
    const response = await fetch('/api/feedback');
    if (!response.ok) return;
    const published = await response.json();
    entries.replaceChildren();
    if (published.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-note';
      empty.textContent = 'The guestbook is just getting started. Leave the first note!';
      entries.append(empty);
      return;
    }
    published.forEach((entry) => entries.append(renderEntry(entry)));
  } catch {
    // Keep the starter message visible if the feedback service is unavailable.
  }
}

messageField.addEventListener('input', () => {
  characterCount.textContent = `${messageField.value.length} / 420`;
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  formStatus.textContent = 'Sending your note…';
  const submitButton = form.querySelector('button[type="submit"]');
  submitButton.disabled = true;

  try {
    const response = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: form.elements.name.value, message: messageField.value }),
    });
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error('The guestbook API route was not found. Nginx needs to proxy /api/feedback to the Node server.');
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not send that note.');
    form.reset();
    characterCount.textContent = '0 / 420';
    formStatus.textContent = 'Thanks! Your note is now public and committed to GitHub.';
    entries.querySelector('.empty-note')?.remove();
    entries.prepend(renderEntry(result.entry));
  } catch (error) {
    formStatus.textContent = error.message || 'Could not send that note right now. Please try again later.';
  } finally {
    submitButton.disabled = false;
  }
});

loadEntries();
