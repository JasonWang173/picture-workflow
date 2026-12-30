const query = new URLSearchParams(location.search)
document.getElementById('reason').textContent = [query.get('address'), query.get('reason')].join(' · ')
